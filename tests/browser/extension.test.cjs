/* global chrome, document, window, requestAnimationFrame, history, MediaRecorder, getComputedStyle, matchMedia */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "../..");
const extensionRoot = path.resolve(process.env.YTAP_EXTENSION_ROOT || root);

test("installed extension preserves media and settings contracts in Chromium", { timeout: 90000 }, async (t) => {
  const scratch = path.join(root, "temporary_files");
  fs.mkdirSync(scratch, { recursive: true });
  const profile = fs.mkdtempSync(path.join(scratch, "browser-test-"));
  const server = http.createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end('<!doctype html><title>Media fixture</title><div class="player"><video id="media" controls muted loop style="width:320px;height:180px"></video><button id="play">Play</button><button id="close">Close</button></div>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: "chromium", headless: process.env.YTAP_HEADED !== "1",
      ignoreDefaultArgs: ["--disable-extensions", "--disable-blink-features=AutomationControlled"],
      // Keep exact CSS-pixel assertions independent of native display scaling.
      args: [`--disable-extensions-except=${extensionRoot}`, `--load-extension=${extensionRoot}`,
        "--autoplay-policy=no-user-gesture-required", "--enable-automation", "--force-device-scale-factor=1",
        "--disable-sync", "--disable-signin"],
    });
    const isExtensionWorker = worker => worker.url().startsWith("chrome-extension://")
      && worker.url().endsWith("/background.js");
    const worker = context.serviceWorkers().find(isExtensionWorker)
      || await context.waitForEvent("serviceworker", { predicate: isExtensionWorker });
    const id = new URL(worker.url()).host;
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const cdp = await context.newCDPSession(page);
    const command = await cdp.send("Browser.getBrowserCommandLine");
    assert.ok(!command.arguments.some(arg => arg.includes("AutomationControlled")));
    assert.ok(command.arguments.includes("--disable-sync"));
    const origin = `http://127.0.0.1:${server.address().port}`;

    async function prepare(url = origin) {
      await worker.evaluate(() => chrome.storage.sync.set({ enabled: true, applyToOtherSites: true }));
      await page.goto(url);
      await page.bringToFront();
      await page.evaluate(async () => {
        const video = document.getElementById("media");
        const canvas = document.createElement("canvas");
        canvas.width = 128; canvas.height = 72;
        document.body.appendChild(canvas);
        const drawing = canvas.getContext("2d");
        const stream = canvas.captureStream(0);
        const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
        const chunks = [];
        const bounded = (promise, step) => Promise.race([promise, new Promise((_, reject) => {
          setTimeout(() => reject(new Error(`Fixture timeout: ${step}`)), 5000);
        })]);
        const recorded = new Promise(resolve => { recorder.onstop = resolve; });
        const frames = new Promise(resolve => {
          recorder.ondataavailable = event => {
            chunks.push(event.data);
            if (chunks.reduce((bytes, chunk) => bytes + chunk.size, 0) > 256) resolve();
          };
        });
        let frame = 0;
        const paint = setInterval(() => {
          drawing.fillStyle = frame++ % 2 ? "#336699" : "#669933"; drawing.fillRect(0, 0, 128, 72);
          stream.getVideoTracks()[0].requestFrame();
        }, 30);
        recorder.start(100);
        await bounded(frames, "encoded frames");
        recorder.stop();
        await bounded(recorded, "recording");
        clearInterval(paint);
        stream.getTracks().forEach(track => track.stop());
        const metadata = new Promise((resolve, reject) => {
          video.addEventListener("loadedmetadata", resolve, { once: true });
          video.addEventListener("error", () => reject(new Error(`Fixture media error: ${video.error?.code} ${video.error?.message}; chunks=${chunks.map(chunk => chunk.size)}`)), { once: true });
        });
        video.preload = "auto";
        const clip = new Blob(chunks, { type: "video/webm" });
        if (clip.size < 100) throw new Error(`Fixture recording is empty: ${clip.size}`);
        video.src = URL.createObjectURL(clip);
        video.load();
        await bounded(metadata, "metadata");
        document.getElementById("play").onclick = () => video.play().catch(() => {});
      });
    }

    await t.test("only new installs initialize the stream switches, with Music opted out", async () => {
      const settings = await worker.evaluate(async () => {
        const keys = ["applyToTwitch", "applyToKick", "applyToYouTubeMusic"];
        for (let i = 0; i < 50; i++) {
          const values = await chrome.storage.sync.get(keys);
          if (values.applyToTwitch && values.applyToKick) return values;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return chrome.storage.sync.get(keys);
      });
      assert.deepEqual(settings, { applyToTwitch: true, applyToKick: true });
    });

    await t.test("autoplay stays paused and one real Play starts the same video", async () => {
      await prepare();
      await page.evaluate(() => document.getElementById("media").play().catch(() => {}));
      assert.equal(await page.locator("video").evaluate(video => video.paused), true);
      await page.locator("#close").click();
      await page.waitForTimeout(400);
      assert.equal(await page.locator("video").evaluate(video => video.paused), true);
      await page.locator("#play").click();
      await page.waitForFunction(() => !document.getElementById("media").paused);
    });

    await t.test("an icon button, an open shadow player and a keyboard shortcut can play and pause", async () => {
      for (const kind of ["icon", "shadow", "shortcut"]) {
        await prepare();
        await page.evaluate(kind => {
          const media = document.getElementById("media");
          const control = document.getElementById("play");
          const owner = media.parentElement;
          window.video = media;
          const toggle = () => media.paused ? media.play().catch(() => {}) : media.pause();
          control.onclick = toggle;
          control.id = "toggle";
          if (kind === "shadow") {
            const host = document.createElement("div");
            document.body.append(host);
            host.attachShadow({ mode: "open" }).append(media, control);
          } else if (kind === "icon") {
            owner.style.cssText = "position:relative;width:320px;height:180px";
            control.innerHTML = '<svg width="24" height="24"><rect width="24" height="24"/></svg>';
            control.style.cssText = "position:absolute;top:60px;left:140px";
          } else {
            document.onkeydown = e => { if (e.key === " ") toggle(); };
          }
        }, kind);
        await page.evaluate(() => window.video.play().catch(() => {}));
        assert.equal(await page.evaluate(() => window.video.paused), true, kind);
        const activate = () => kind === "shortcut" ? page.keyboard.press("Space") : page.locator("#toggle").click();
        await activate();
        await page.waitForFunction(() => !window.video.paused && window.video.currentTime > 0);
        await activate();
        await page.waitForTimeout(400);
        assert.equal(await page.evaluate(() => window.video.paused), true, kind);
      }
    });

    await t.test("a user-started preroll hands playback to its content video, not an unrelated overlay", async () => {
      const bridge = "https://imasdk.googleapis.com/js/core/bridge-test.html";
      await context.route(bridge, route => route.fulfill({ contentType: "text/html", body: "" }));
      try {
        for (const kind of ["plain", "new-source", "new-route", "ambiguous", "still-playing", "preroll"]) {
          await prepare();
          await page.evaluate(({ bridge, kind }) => {
            const media = document.getElementById("media");
            const player = media.parentElement;
            player.style.position = "relative";
            if (kind === "ambiguous") player.append(document.createElement("video"));
            const layer = document.createElement("div");
            layer.style.cssText = "position:absolute;inset:0;width:320px;height:180px";
            const ad = media.cloneNode();
            ad.id = "preroll";
            ad.muted = true;
            ad.controls = false;
            layer.append(ad);
            if (kind !== "plain") {
              const frame = document.createElement("iframe");
              frame.src = bridge;
              frame.hidden = true;
              layer.append(frame);
            }
            const slot = document.createElement("div");
            slot.append(layer);
            player.append(slot);
            ad.onclick = () => {
              // The media clock can advance before Chromium dispatches playing.
              ad.addEventListener("playing", () => { ad.dataset.started = "true"; }, { once: true });
              ad.play().catch(() => {});
            };
          }, { bridge, kind });
          await page.waitForFunction(() => document.getElementById("preroll").readyState >= 3);
          const ad = page.locator("#preroll");
          await ad.evaluate(video => video.play().catch(() => {}));
          assert.equal(await ad.evaluate(video => video.paused), true);
          await ad.click();
          await page.waitForFunction(() => {
            const video = document.getElementById("preroll");
            return video.dataset.started === "true" && !video.paused && video.currentTime > 0;
          });
          await page.evaluate(async kind => {
            const ad = document.getElementById("preroll");
            const media = document.getElementById("media");
            if (kind !== "still-playing") {
              ad.pause();
              ad.removeAttribute("src");
              ad.load();
            }
            if (kind === "new-source") media.src = URL.createObjectURL(await (await fetch(media.src)).blob());
            if (kind === "new-route") history.pushState({}, "", "/next");
            await media.play().catch(() => {});
          }, kind);
          assert.equal(await page.locator("#media").evaluate(video => video.paused), kind !== "preroll", kind);
          if (kind === "preroll") await page.waitForFunction(() => document.getElementById("media").currentTime > 0);
        }
      } finally {
        await context.unroute(bridge);
      }
    });

    await t.test("an unlabelled embedded controller delegates Play and Pause without broadening autoplay", async () => {
      await prepare();
      const bytes = await page.evaluate(async () => {
        const response = await fetch(document.getElementById("media").currentSrc);
        return Array.from(new Uint8Array(await response.arrayBuffer()));
      });
      const childUrl = "https://embed.example/video";
      await context.route(childUrl, route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
        <div style="position:relative;width:320px;height:180px">
          <video id="media" muted loop style="width:320px;height:180px"></video>
          <pjsdiv style="position:absolute;inset:0;display:block"><pjsdiv id="toggle"
            style="display:block;position:absolute;inset:0"></pjsdiv><pjsdiv id="settings" role="menuitem"
            style="display:block;position:absolute;right:15px;bottom:15px;width:36px;height:36px"></pjsdiv></pjsdiv>
        </div>
        <button id="plain">Continue</button>
        <video id="other" muted></video>
        <script>
          const media = document.getElementById('media');
          const other = document.getElementById('other');
          window.controllerRequests = 0;
          window.pageAttempts = 0;
          const attempt = video => video.play().catch(() => {});
          document.getElementById('toggle').onclick = () => {
            window.controllerRequests++;
            if (media.paused) { attempt(other); attempt(media); }
            else media.pause();
          };
          for (const control of ['settings', 'plain']) document.getElementById(control).onclick = () => {
            window.pageAttempts++; attempt(media);
          };
        </script>` }));
      try {
        const attached = page.waitForEvent("frameattached");
        await page.evaluate(url => {
          const iframe = document.createElement("iframe");
          iframe.width = 455;
          iframe.height = 340;
          iframe.src = url;
          document.body.appendChild(iframe);
        }, childUrl);
        const frame = await attached;
        await frame.waitForURL(childUrl);
        await frame.evaluate(data => {
          const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: "video/webm" }));
          document.getElementById("media").src = url;
          document.getElementById("other").src = url;
        }, bytes);
        await frame.waitForFunction(() => document.getElementById("media").readyState >= 3);
        await frame.evaluate(() => document.getElementById("media").play().catch(() => {}));
        assert.equal(await frame.locator("#media").evaluate(video => video.paused), true);
        await frame.locator("#settings").click();
        await frame.locator("#plain").click();
        await frame.waitForFunction(() => window.pageAttempts === 2);
        assert.equal(await frame.locator("#media").evaluate(video => video.paused), true);
        await frame.locator("#toggle").click();
        await frame.waitForFunction(() => !document.getElementById("media").paused && document.getElementById("media").currentTime > 0);
        assert.equal(await frame.locator("#other").evaluate(video => video.paused), true);
        assert.equal(await frame.evaluate(() => window.controllerRequests), 1);
        await frame.locator("#toggle").click();
        await frame.waitForFunction(() => document.getElementById("media").paused);
        assert.equal(await frame.evaluate(() => window.controllerRequests), 2);
      } finally {
        await context.unroute(childUrl);
      }
    });

    await t.test("a MediaStream remains native and replacing it restores recorded-video blocking", async () => {
      await prepare();
      await page.evaluate(async () => {
        const video = document.getElementById("media");
        const canvas = document.createElement("canvas");
        canvas.width = 128; canvas.height = 72;
        document.body.appendChild(canvas);
        const drawing = canvas.getContext("2d");
        const paint = setInterval(() => {
          drawing.fillStyle = "#336699";
          drawing.fillRect(0, 0, 128, 72);
        }, 30);
        video.srcObject = canvas.captureStream(30);
        video.autoplay = true;
        await Promise.race([video.play(), new Promise((_, reject) => setTimeout(() => reject(new Error("Live stream did not start")), 5000))]);
        clearInterval(paint);
      });
      await page.waitForFunction(() => !document.getElementById("media").paused);
      assert.equal(await page.locator("video").evaluate(video => video.autoplay), true);
      await page.evaluate(async () => {
        const video = document.getElementById("media");
        video.srcObject.getTracks().forEach(track => track.stop());
        video.srcObject = null;
        video.pause();
        await video.play().catch(() => {});
      });
      assert.equal(await page.locator("video").evaluate(video => video.paused), true);
    });

    await t.test("a retained related frame loses playback permission after parent SPA navigation", async () => {
      await prepare();
      const source = await page.locator("video").getAttribute("src");
      const attached = page.waitForEvent("frameattached");
      await page.evaluate(() => document.body.appendChild(document.createElement("iframe")));
      const frame = await attached;
      await frame.evaluate(src => {
        document.body.innerHTML = '<video id="media" muted loop></video><button id="play">Play</button>';
        const video = document.getElementById("media");
        video.src = src;
        document.getElementById("play").onclick = () => video.play().catch(() => {});
      }, source);
      await frame.waitForFunction(() => document.getElementById("media").readyState > 0);
      const referrer = await frame.evaluate(() => document.referrer);
      await frame.evaluate(() => document.getElementById("media").play().catch(() => {}));
      assert.equal(await frame.locator("video").evaluate(video => video.paused), true);
      await frame.locator("#play").click();
      await frame.waitForFunction(() => !document.getElementById("media").paused);
      await frame.locator("video").evaluate(video => video.pause());

      for (const route of ["/next", "/"]) {
        await page.evaluate(pathname => history.pushState({}, "", pathname), route);
        assert.equal(await frame.evaluate(() => document.referrer), referrer);
        assert.equal(frame.url(), "about:blank");
        await frame.evaluate(() => document.getElementById("media").play().catch(() => {}));
        assert.equal(await frame.locator("video").evaluate(video => video.paused), true,
          "an earlier manual Play must not authorize the retained frame on another route");
      }
      await frame.locator("#play").click();
      await frame.waitForFunction(() => !document.getElementById("media").paused);
    });

    await t.test("a click-to-load poster authorizes only its own new YouTube frame", async () => {
      await prepare();
      const bytes = await page.locator("video").evaluate(async v => [...new Uint8Array(await (await fetch(v.currentSrc)).arrayBuffer())]);
      const embed = "https://www.youtube-nocookie.com/embed/";
      await context.route(embed + "**", route => {
        if (route.request().url().endsWith("?clip")) return route.fulfill({ contentType: "video/webm", body: Buffer.from(bytes) });
        return route.fulfill({ contentType: "text/html", body: `<!doctype html>
          <video class="html5-main-video" src="?clip" muted loop></video>
          <script>document.querySelector("video").play().catch(() => {}).finally(() => { window.done = true; });</script>` });
      });
      try {
        await page.evaluate(embed => {
          document.body.innerHTML = '<lite-youtube videoid="example1234"><button class="lty-playbtn">Play</button></lite-youtube>';
          const owner = document.querySelector("lite-youtube");
          owner.onclick = () => {
            for (const id of ["another1234", "example1234"]) {
              const frame = document.createElement("iframe");
              frame.src = embed + id + "?autoplay=1";
              (id === "example1234" ? owner : document.body).append(frame);
            }
          };
        }, embed);
        await page.locator("lite-youtube button").click();
        await page.waitForFunction(() => document.querySelectorAll("iframe").length === 2);
        for (const name of ["example1234", "another1234"]) {
          const video = page.frameLocator(`iframe[src*="${name}"]`).locator("video");
          await video.waitFor();
          const frame = await (await video.elementHandle()).ownerFrame();
          await frame.waitForFunction(() => window.done);
          assert.equal(await video.evaluate(v => v.paused), name !== "example1234", name);
        }
      } finally {
        await context.unroute(embed + "**");
      }
    });

    await t.test("the saved top-level exception follows dedicated players across real frame origins", async () => {
      await prepare();
      const bytes = await page.locator("video").evaluate(async video => [...new Uint8Array(await (await fetch(video.currentSrc)).arrayBuffer())]);
      const parent = "https://viewer.example/";
      const players = ["https://www.youtube.com/embed/example", "https://player.twitch.tv/embed", "https://player.kick.com/embed"];
      await context.route(parent, route => route.fulfill({ contentType: "text/html", body: '<!doctype html><title>Embed fixture</title>' }));
      for (const url of players) await context.route(url + "**", route => {
        if (route.request().url().endsWith("?media")) return route.fulfill({ contentType: "video/webm", body: Buffer.from(bytes) });
        return route.fulfill({ contentType: "text/html", body: `<!doctype html>
          <video id="media" class="html5-main-video" src="?media" preload="auto" muted loop style="width:320px;height:180px"></video>
          <script>
            window.playingCount = 0;
            const video = document.getElementById("media");
            video.addEventListener("playing", () => window.playingCount++);
            video.addEventListener("loadeddata", () => video.play().catch(() => {}).finally(() => { window.attempted = true; }), {once:true});
          </script>` });
      });
      try {
        for (const excluded of [false, true]) {
          await worker.evaluate(exclude => chrome.storage.sync.set({ enabled: true, applyToYouTube: true, applyToEmbedded: true,
            applyToKick: true, applyToTwitch: true, applyToOtherSites: false, siteExclusions: exclude ? ["viewer.example"] : [] }), excluded);
          await page.goto(parent);
          const frames = players.map(url => page.waitForEvent("framenavigated", { predicate: frame => frame.url() === url }));
          await page.evaluate(urls => {
            for (const url of urls) {
              const frame = document.createElement("iframe");
              frame.src = url;
              document.body.append(frame);
            }
          }, players);
          for (const frame of await Promise.all(frames)) {
            await frame.waitForFunction(() => window.attempted === true);
            const video = frame.locator("video");
            assert.equal(await video.evaluate(v => v.paused), !excluded, frame.url());
            if (excluded) await frame.waitForFunction(() => window.playingCount > 0);
            else if (!frame.url().includes("kick.com")) assert.equal(await frame.evaluate(() => window.playingCount), 0, frame.url());
          }
        }
      } finally {
        for (const url of players) await context.unroute(url + "**");
        await context.unroute(parent);
        await worker.evaluate(() => chrome.storage.sync.set({ siteExclusions: [], applyToTwitch: false, applyToKick: false }));
      }
    });

    await t.test("the visibility handler leaves a native Picture-in-Picture video playing", async (pipTest) => {
      if (!await page.evaluate(() => document.pictureInPictureEnabled)) {
        pipTest.skip("Native picture-in-picture is unavailable in this Chromium run");
        return;
      }
      await prepare();
      await worker.evaluate(() => chrome.storage.sync.set({ pauseOnHidden: true, resumeOnVisible: true, ignoreMiniplayer: false }));
      try {
        await page.bringToFront();
        await page.locator("#play").click();
        await page.waitForFunction(() => !document.getElementById("media").paused);
        await page.evaluate(() => {
          const button = document.createElement("button");
          button.id = "pip";
          button.textContent = "Picture-in-Picture";
          button.onclick = () => document.getElementById("media").requestPictureInPicture().catch(error => { window.pipError = error.name; });
          document.body.append(button);
        });
        await page.locator("#pip").click();
        await page.waitForFunction(() => document.pictureInPictureElement || window.pipError);
        assert.equal(await page.evaluate(() => window.pipError || document.pictureInPictureElement?.id), "media");
        // Chromium can report the opener as visible while the floating window
        // is active. Exercise the hide branch with the native PiP element intact.
        const runHiddenHandler = () => {
          Object.defineProperty(document, "hidden", { value: true, configurable: true });
          try {
            document.dispatchEvent(new Event("visibilitychange"));
            return document.getElementById("media").paused;
          } finally {
            Reflect.deleteProperty(document, "hidden");
          }
        };
        assert.equal(await page.evaluate(runHiddenHandler), false);
        await page.evaluate(async () => { await document.exitPictureInPicture(); });
        assert.equal(await page.evaluate(runHiddenHandler), true, "non-floating video must still pause");
      } finally {
        await worker.evaluate(() => chrome.storage.sync.set({ pauseOnHidden: false, resumeOnVisible: false, ignoreMiniplayer: true }));
      }
    });

    await t.test("unlabelled player-specific Play controls work without authorizing Close", async () => {
      for (const className of ["plyr__control--overlaid", "jw-icon-playback", "vjs-big-play-button"]) {
        await prepare();
        await page.evaluate(() => document.getElementById("media").play().catch(() => {}));
        await page.locator("#close").click();
        assert.equal(await page.locator("video").evaluate(video => video.paused), true);
        await page.locator("#play").evaluate((button, name) => {
          button.id = "control";
          button.className = name;
          button.textContent = "";
          button.style.cssText = "width:48px;height:32px";
        }, className);
        await page.locator("#control").click();
        await page.waitForFunction(() => !document.getElementById("media").paused);
      }
    });

    await t.test("the Music switch controls its own player independently of YouTube", async () => {
      const pattern = "https://music.youtube.com/**";
      await context.route(pattern, route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
        <video id="media" loop muted></video>
        <ytmusic-player-bar><button id="play">Start</button></ytmusic-player-bar>` }));
      try {
        await prepare("https://music.youtube.com/watch?v=first");
        await page.evaluate(() => document.getElementById("media").play());
        assert.equal(await page.locator("video").evaluate(video => video.paused), false);
        await worker.evaluate(() => chrome.storage.sync.set({ applyToYouTube: false, applyToYouTubeMusic: true }));
        await prepare("https://music.youtube.com/watch?v=next");
        await page.evaluate(() => document.getElementById("media").play().catch(() => {}));
        assert.equal(await page.locator("video").evaluate(video => video.paused), true);
        await page.locator("#play").evaluate(control => { control.id = "play-pause-button"; });
        await page.locator("#play-pause-button").click();
        await page.waitForFunction(() => !document.getElementById("media").paused);
      } finally {
        await context.unroute(pattern);
        await worker.evaluate(() => chrome.storage.sync.set({ applyToYouTube: true, applyToYouTubeMusic: false }));
      }
    });

    await t.test("Twitch audio controls preserve autoplay blocking and manual pause", async () => {
      const pattern = "https://www.twitch.tv/**";
      await context.route(pattern, route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
        <div class="video-player">
          <video id="other" muted></video>
          <button data-a-target="player-play-pause-button" aria-label="Play"></button>
        </div>
        <div data-a-target="player-container">
          <video id="media" loop muted style="width:320px;height:180px"></video>
          <button id="play" data-a-target="player-play-pause-button" aria-label="Pause"></button>
          <button id="sound" data-a-target="player-mute-unmute-button"><svg width="20" height="20"><rect width="20" height="20"/></svg></button>
        </div>` }));
      try {
        await worker.evaluate(() => chrome.storage.sync.set({ enabled: true, applyToTwitch: true }));
        await prepare("https://www.twitch.tv/channel-a");
        await page.evaluate(async () => {
          const media = document.getElementById("media");
          const play = document.getElementById("play");
            const other = document.getElementById("other");
            other.src = media.src;
            other.nextElementSibling.onclick = () => other.play();
          window.toggleCount = 0;
          window.playEvents = 0;
          media.onplay = () => window.playEvents++;
          document.getElementById("sound").onclick = () => { media.muted = !media.muted; };
          play.onclick = () => {
            window.toggleCount++;
            const start = play.getAttribute("aria-label") === "Play";
            play.setAttribute("aria-label", start ? "Pause" : "Play");
            if (start) media.play();
            else media.pause();
          };
          await media.play();
        });
        const snapshot = () => page.locator("#media").evaluate(media =>
          [media.paused, media.muted, window.toggleCount, window.playEvents]);
        assert.deepEqual(await snapshot(), [true, true, 0, 0]);
        await page.locator("#sound rect").click();
        await page.waitForTimeout(300);
        assert.deepEqual(await snapshot(), [true, false, 0, 0]);
        await page.locator("#play").click();
        await page.waitForFunction(() => document.getElementById("media").currentTime > 0);
        assert.deepEqual(await snapshot(), [false, false, 2, 1]);
        const other = page.locator("#other");
        await other.evaluate(video => video.play());
        assert.equal(await other.evaluate(video => video.paused), true);
        await page.evaluate(() => {
          history.pushState({}, "", "/directory");
          document.getElementById("media").currentTime = 0;
        });
        await page.waitForFunction(() => document.getElementById("media").currentTime > 0);
        await page.waitForTimeout(350);
        assert.deepEqual(await snapshot(), [false, false, 2, 1]);
        await page.locator("#play").click();
        await page.locator("#sound").press("Space");
        await page.waitForTimeout(300);
        assert.deepEqual(await snapshot(), [true, true, 3, 1]);
      } finally {
        await context.unroute(pattern);
        await worker.evaluate(() => chrome.storage.sync.set({ applyToTwitch: false }));
      }
    });

    await t.test("protection activation preserves manually started playback", async () => {
      await worker.evaluate(() => chrome.storage.sync.set({ enabled: false }));
      await page.goto(origin);
      await prepare();
      await worker.evaluate(() => chrome.storage.sync.set({ enabled: false }));
      await page.locator("#play").click();
      await page.waitForFunction(() => !document.getElementById("media").paused);
      await worker.evaluate(() => chrome.storage.sync.set({ enabled: true }));
      await page.waitForTimeout(300);
      assert.equal(await page.locator("video").evaluate(video => video.paused), false);
    });

    await t.test("channel exceptions release the original watch request without authorizing stale or unknown owners", async () => {
      const pattern = "https://www.youtube.com/**";
      const fixtureRoute = route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
        <title>Watch navigation fixture</title>
        <ytd-watch-flexy><div id="movie_player" class="html5-video-player">
          <video id="media" class="html5-main-video" controls muted loop style="width:320px;height:180px"></video>
          <button id="play" class="ytp-play-button" aria-label="Play">Play</button></div><ytd-video-owner-renderer></ytd-video-owner-renderer></ytd-watch-flexy>
        <script>
          const watch = document.querySelector('ytd-watch-flexy');
          const owner = watch.querySelector('ytd-video-owner-renderer');
          const video = document.querySelector('video');
          const player = document.getElementById('movie_player');
          let active = null;
          window.fixture = {
            navigate(id, notify = true) {
              video.pause();
              owner.replaceChildren();
              if (id) {
                watch.setAttribute('video-id', id);
                player.getVideoData = () => ({ video_id: id });
              }
              history.pushState({}, '', id ? '/watch?v=' + id : '/feed/subscriptions');
              if (notify) window.dispatchEvent(new Event('yt-navigate-start'));
            },
            exposeOwner(handle, notify = true) {
              const link = document.createElement('a');
              link.href = '/@' + handle;
              owner.replaceChildren(link);
              if (notify) window.dispatchEvent(new Event('yt-navigate-finish'));
            },
            start(retry = false) {
              const request = active = { outcome: 'pending', plays: 0, sameRequest: false };
              const first = video.play();
              first.then(() => request.outcome = 'allowed', error => request.outcome = error.name);
              if (retry) {
                const second = video.play();
                request.sameRequest = second === first;
                second.catch(() => {});
              }
            },
            snapshot() { return { ...active, paused: video.paused, time: video.currentTime }; },
          };
          video.addEventListener('play', () => { if (active) active.plays++; });
        </script>` });
      await context.route(pattern, fixtureRoute);
      const inspect = async expression => {
        const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: false });
        assert.equal(result.exceptionDetails, undefined);
        return result.result.value;
      };
      async function waitForOutcome() {
        for (let n = 0; n < 40; n++) {
          const current = await inspect("fixture.snapshot()");
          if (current.outcome !== "pending") return current;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.fail("the watch request never settled");
      }
      try {
        await worker.evaluate(() => chrome.storage.sync.set({ enabled: true, applyToYouTube: true,
          allowlist: ["/@fixture-allowed"], pauseOnHidden: false, debug: false }));
        await prepare("https://www.youtube.com/feed/subscriptions");
        await inspect(`fixture.navigate('late'); fixture.start(true);`);
        const waiting = await inspect("fixture.snapshot()");
        assert.equal(waiting.outcome, "pending", "unresolved allowlist owner must not reject the original Play immediately");
        assert.equal(waiting.paused, true);
        assert.equal(waiting.plays, 0);
        assert.equal(waiting.sameRequest, true, "duplicate calls share the pending playback request");

        await inspect("fixture.exposeOwner('fixture-allowed')");
        const released = await waitForOutcome();
        assert.equal(released.outcome, "allowed", "late owner metadata releases the same original Play promise");
        assert.equal(released.paused, false);
        assert.equal(released.plays, 1);

        await inspect("fixture.navigate('other'); fixture.start(); fixture.exposeOwner('fixture-other')");
        assert.equal((await waitForOutcome()).outcome, "NotAllowedError");
        assert.equal((await inspect("fixture.snapshot()")).plays, 0);

        await inspect("fixture.navigate('unknown'); fixture.start()");
        assert.equal((await waitForOutcome()).outcome, "NotAllowedError", "unknown channels remain blocked after the deadline");
        assert.equal((await inspect("fixture.snapshot()")).plays, 0);

        await inspect("fixture.navigate('abandoned'); fixture.start(); fixture.navigate('destination', false); fixture.exposeOwner('fixture-allowed', false)");
        assert.equal((await waitForOutcome()).outcome, "AbortError");
        assert.equal((await inspect("fixture.snapshot()")).plays, 0, "a later watched video cannot inherit the pending request");

        await inspect("fixture.navigate('pending-settings'); fixture.start()");
        assert.equal((await inspect("fixture.snapshot()")).outcome, "pending");
        await worker.evaluate(() => chrome.storage.sync.set({ allowlist: ["/@fixture-next"] }));
        assert.equal((await waitForOutcome()).outcome, "AbortError", "a settings change cancels the old autoplay request");
        await inspect("fixture.exposeOwner('fixture-next')");
        assert.equal((await inspect("fixture.snapshot()")).paused, true);

        await inspect("fixture.navigate('manual'); fixture.start()");
        await page.locator("#play").click();
        const manual = await waitForOutcome();
        assert.equal(manual.outcome, "AbortError", "genuine Play supersedes the pending autoplay");
        await page.waitForFunction(() => window.fixture.snapshot().plays === 1 && !window.fixture.snapshot().paused);

        const direct = await inspect(`(() => {
          fixture.navigate('known'); fixture.exposeOwner('fixture-next'); fixture.start();
          return fixture.snapshot();
        })()`);
        assert.equal(direct.paused, false, "known exceptions delegate Play before the navigation refresh");
        assert.equal((await waitForOutcome()).outcome, "allowed");
      } finally {
        await context.unroute(pattern, fixtureRoute);
      }
    });

    await t.test("settings in another tab never start a paused channel video", async () => {
      await context.route("https://www.youtube.com/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
        <title>Channel playback fixture</title>
        <ytd-watch-flexy video-id="example"><div id="movie_player" class="html5-video-player">
          <video id="media" class="html5-main-video" controls muted loop style="width:320px;height:180px"></video>
          <button id="play" class="ytp-play-button" aria-label="Play">Play</button>
          <button id="pause" aria-label="Pause">Pause</button></div></ytd-watch-flexy>
        <script>
          document.querySelector('ytd-watch-flexy').data = {
            currentVideoEndpoint: { watchEndpoint: { videoId: 'example' } },
            contents: { twoColumnWatchNextResults: { results: { results: { contents: [
              { videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: {
                navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@example' } }
              } } } }
            ] } } } }
          };
          document.getElementById('movie_player').getVideoData = () => ({ video_id: 'example' });
          window.fixture = { play: 0, playing: 0, disarm: 0, config: 0 };
          for (const type of ['play', 'playing']) document.getElementById('media').addEventListener(type, () => window.fixture[type]++);
          window.addEventListener('ytap-disarm', () => window.fixture.disarm++);
          window.addEventListener('ytap-config', () => window.fixture.config++);
          document.getElementById('pause').onclick = () => document.getElementById('media').pause();
        </script>` }));
      const inspect = async expression => {
        let timer;
        try {
          const result = await Promise.race([
            cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: false }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Media inspection timed out")), 5000); }),
          ]);
          assert.equal(result.exceptionDetails, undefined);
          return result.result.value;
        } finally { clearTimeout(timer); }
      };
      const waitForUpdate = async (key, before) => {
        const end = Date.now() + 5000;
        while (await inspect(`window.fixture.${key}`) <= before) {
          assert.ok(Date.now() < end, "the updated channel decision must reach the media document");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      };
      const snapshot = () => inspect("({ ...window.fixture, paused: document.getElementById('media').paused, time: document.getElementById('media').currentTime, hidden: document.hidden })");
      await worker.evaluate(() => chrome.storage.sync.set({ enabled: true, applyToYouTube: true, allowlist: [], pauseOnHidden: false, resumeOnVisible: false, debug: true }));
      await prepare("https://www.youtube.com/watch?v=example");
      assert.equal(await inspect("HTMLMediaElement.prototype.play.toString().includes('[native code]')"), false);
      assert.equal(await inspect("document.getElementById('media').play().then(() => 'allowed', error => error.name)"), "NotAllowedError");
      const blocked = await snapshot();
      assert.equal(blocked.paused, true);
      assert.equal(blocked.play, 0);
      const opened = context.waitForEvent("page");
      await worker.evaluate(async url => {
        const [videoTab] = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
        await chrome.tabs.create({ windowId: videoTab.windowId, url, active: true });
      }, `chrome-extension://${id}/popup.html`);
      const ui = await opened;
      try {
        await ui.goto(`chrome-extension://${id}/popup.html`);
        await ui.waitForFunction(() => document.documentElement.classList.contains("settings-ready"));
        await ui.bringToFront();
        await ui.locator("#newItem").fill("/@example");
        await ui.locator("#addBtn").click();
        await waitForUpdate("disarm", blocked.disarm);
        const afterException = await snapshot();
        const [videoTab] = await worker.evaluate(() => chrome.tabs.query({ url: "https://www.youtube.com/*" }));
        assert.equal(videoTab.active, false, "settings must be edited from a different active tab");
        assert.equal(afterException.paused, true);
        assert.equal(afterException.play, 0, "adding an exception must not issue native Play in another tab");
        assert.equal(afterException.time, blocked.time);

        await page.bringToFront();
        await page.locator("#play").click();
        await page.waitForFunction(() => !document.getElementById("media").paused);
        await page.locator("#pause").click();
        const manuallyPaused = await snapshot();
        assert.equal(manuallyPaused.paused, true);
        await inspect("window.dispatchEvent(new Event('ytap-resume'))");
        const afterLateDecision = await snapshot();
        assert.equal(afterLateDecision.paused, true);
        assert.equal(afterLateDecision.play, manuallyPaused.play, "a late channel decision must not override manual Pause");
        assert.equal(afterLateDecision.time, manuallyPaused.time);
        await ui.goto(`chrome-extension://${id}/options.html`);
        await ui.waitForFunction(() => document.documentElement.classList.contains("settings-ready"));
        await ui.bringToFront();
        await ui.locator("#applyToKick + .slider").click();
        await waitForUpdate("config", manuallyPaused.config);
        let afterRefresh = await snapshot();
        assert.equal(afterRefresh.paused, true);
        assert.equal(afterRefresh.play, manuallyPaused.play);
        assert.equal(afterRefresh.time, manuallyPaused.time);
        await ui.locator("#debug + .slider").click();
        await waitForUpdate("config", afterRefresh.config);
        afterRefresh = await snapshot();
        assert.equal(afterRefresh.paused, true);
        assert.equal(afterRefresh.play, manuallyPaused.play);
        assert.equal(afterRefresh.time, manuallyPaused.time);
      } finally {
        await ui.close();
        await context.unroute("https://www.youtube.com/**");
        await worker.evaluate(() => chrome.storage.sync.set({ allowlist: [], debug: false }));
      }
    });

    await t.test("YouTube frame diagnostics stay bounded across native Play, Pause and resume", async () => {
      await context.route("https://www.youtube.com/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
        <title>Playback timing fixture</title><div id="movie_player" class="html5-video-player">
        <video id="media" class="html5-main-video" muted loop style="width:320px;height:180px"></video>
        <button id="play" class="ytp-play-button" aria-label="Play">Play</button>
        <button id="pause" aria-label="Pause">Pause</button></div><script>
          const video = document.getElementById('media');
          document.getElementById('movie_player').getVideoData = () => ({ video_id: 'example' });
          window.timingFixture = { play: 0, playing: 0, requests: 0, pending: new Set() };
          for (const type of ['play', 'playing']) video.addEventListener(type, () => window.timingFixture[type]++);
          const request = video.requestVideoFrameCallback;
          const cancel = video.cancelVideoFrameCallback;
          video.requestVideoFrameCallback = function(callback) {
            window.timingFixture.requests++;
            const id = request.call(this, (now, metadata) => { window.timingFixture.pending.delete(id); callback(now, metadata); });
            window.timingFixture.pending.add(id); return id;
          };
          video.cancelVideoFrameCallback = function(id) { window.timingFixture.pending.delete(id); return cancel.call(this, id); };
          document.getElementById('pause').onclick = () => video.pause();
        </script>` }));
      const messages = [];
      const errors = [];
      const collect = message => { if (message.text().includes("[YT-AP")) messages.push(message.text()); };
      const collectError = error => errors.push(error.message);
      page.on("console", collect);
      page.on("pageerror", collectError);
      try {
        await worker.evaluate(() => chrome.storage.sync.set({ enabled: true, applyToYouTube: true, allowlist: [], debug: true }));
        await prepare("https://www.youtube.com/watch?v=example");
        assert.equal(await page.evaluate(() => document.getElementById("media").play().then(() => "allowed", error => error.name)), "NotAllowedError");
        assert.equal(await page.evaluate(() => window.timingFixture.play), 0);
        const originalSource = await page.locator("video").evaluate(video => video.currentSrc);
        const thirdFrame = page.waitForEvent("console", { predicate: message => message.text().includes("YouTube frame sample sample=3") });
        await page.locator("#play").click();
        await thirdFrame;
        const first = messages.filter(message => message.includes("YouTube frame sample"));
        assert.equal(first.length, 3);
        assert.match(first[0], /nativeToCallbackMs=\d+.*intentToNativeMs=\d+.*nativeToPlayingMs=\d+/);
        assert.match(first[0], /mediaClockMinusFrameMs=-?\d+.*callbackLateMs=-?\d+.*decoderMs=(?:\d+|unknown).*totalFrames=\d+/);
        assert.ok(messages.some(message => /delegated click.*atMs=\d+.*inputQueueMs=\d+/.test(message)));
        await page.locator("#pause").click();
        const resumedFrame = page.waitForEvent("console", { predicate: message => message.text().includes("YouTube frame sample sample=1") });
        await page.locator("#play").click();
        await resumedFrame;
        await worker.evaluate(() => chrome.storage.sync.set({ debug: false }));
        await page.waitForTimeout(1200);
        assert.equal(messages.filter(message => message.includes("YouTube frame sample")).length, 4);
        const observed = await page.evaluate(() => ({ play: window.timingFixture.play, requests: window.timingFixture.requests,
          pending: window.timingFixture.pending.size, paused: document.getElementById("media").paused }));
        assert.deepEqual(observed, { play: 2, requests: 4, pending: 0, paused: false });
        assert.equal(await page.locator("video").evaluate(video => video.currentSrc), originalSource);
        await page.locator("#pause").click();
        await page.locator("#play").click();
        await page.waitForFunction(() => window.timingFixture.play === 3);
        assert.equal(await page.evaluate(() => window.timingFixture.requests), 4, "Debug off must not collect frames on the next manual start");
        assert.deepEqual(errors, []);
      } finally {
        page.off("console", collect);
        page.off("pageerror", collectError);
        await context.unroute("https://www.youtube.com/**");
        await worker.evaluate(() => chrome.storage.sync.set({ debug: false }));
      }
    });

    await t.test("popup and options retain keyboard focus when a rule is removed", async () => {
      await worker.evaluate(() => chrome.storage.sync.set({
        allowlist: ["/@alpha", "/@beta"], siteLibrary: ["alpha.example", "beta.example"],
      }));
      for (const [entry, list, input] of [["popup", "list", "newItem"], ["options", "siteLibraryList", "siteInput"]]) {
        await page.goto(`chrome-extension://${id}/${entry}.html`);
        const buttons = page.locator(`#${list} button`);
        await buttons.first().waitFor();
        await buttons.first().focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(listId => document.getElementById(listId).querySelectorAll("button").length === 1, list);
        // Read current DOM and focus atomically: a completed storage refresh may
        // replace the node a locator resolved in the preceding browser task.
        const focus = await page.evaluate(listId => {
          const button = document.getElementById(listId).querySelector("button");
          return { preserved: document.activeElement === button, active: document.activeElement?.tagName };
        }, list);
        assert.equal(focus.preserved, true, `${entry} focus after removal: ${focus.active}`);
        await page.keyboard.press("Enter");
        await page.waitForFunction(inputId => document.activeElement === document.getElementById(inputId), input);
      }
    });

    await t.test("saved switches are correct from their first visible frame", async () => {
      const view = await context.newPage();
      try {
        await view.addInitScript(() => {
          const read = chrome.storage.sync.get.bind(chrome.storage.sync);
          chrome.storage.sync.get = async (...args) => {
            await new Promise(resolve => setTimeout(resolve, 60));
            return read(...args);
          };
          window.settingsFrames = [];
          let remaining = 3;
          const started = performance.now();
          const inspect = () => {
            const input = document.getElementById("enabled");
            if (input) {
              const slider = input.nextElementSibling;
              window.settingsFrames.push({ checked: input.checked, visible: getComputedStyle(slider).visibility,
                transform: getComputedStyle(slider, "::before").transform });
              if (getComputedStyle(slider).visibility === "visible") remaining--;
            }
            if (remaining > 0 && performance.now() - started < 5000) requestAnimationFrame(inspect);
            else window.settingsFramesDone = true;
          };
          requestAnimationFrame(inspect);
        });
        for (const [surface, offset] of [["popup", 18], ["options", 20]]) {
          await view.goto(`chrome-extension://${id}/${surface}.html`);
          await view.waitForFunction(() => window.settingsFramesDone && document.documentElement.classList.contains("settings-ready"));
          const frames = await view.evaluate(() => window.settingsFrames.filter(frame => frame.visible === "visible"));
          assert.ok(frames.length > 0);
          assert.ok(frames.every(frame => frame.checked && frame.transform === `matrix(1, 0, 0, 1, ${offset}, 0)`));
          if (surface === "options") assert.equal(await view.locator("#debug").isDisabled(), false);
          const descriptions = await view.locator("#enabled").evaluate(input => input.getAttribute("aria-describedby").split(" ").map(id => document.getElementById(id).textContent).join(" "));
          assert.doesNotMatch(descriptions, /could not/);
          assert.equal(await view.locator(".slider").first().evaluate(slider => getComputedStyle(slider, "::before").transitionDuration), "0.2s");
        }
      } finally { await view.close(); }
    });

    await t.test("popup manages website rules without opening options", async () => {
      await worker.evaluate(() => chrome.storage.sync.set({ uiLanguage: "en", enabled: true, siteLibrary: [], siteExclusions: [] }));
      await page.goto(`chrome-extension://${id}/popup.html`);
      await page.waitForFunction(() => document.documentElement.classList.contains("settings-ready"));
      const pages = context.pages().length;
      const feedback = await page.locator(".site-feedback").evaluate(node => ({ height: node.getBoundingClientRect().height, display: getComputedStyle(node).display }));
      assert.equal(feedback.height, 0, "an empty message must not reserve a stripe");
      assert.notEqual(feedback.display, "none", "keep the live region available for later feedback");
      await page.locator("#siteInput").fill("video.example");
      await page.locator("#siteInput").press("Enter");
      const blocking = page.locator("#siteLibraryList .site-blocking");
      await blocking.waitFor({ state: "attached" });
      assert.equal(await blocking.isChecked(), true);
      await blocking.focus();
      await page.keyboard.press("Space");
      await page.waitForFunction(() => !document.querySelector(".site-blocking").checked && document.querySelector(".site-blocking").getAttribute("aria-busy") === "false");
      assert.equal(await page.locator("#siteLibraryList .site-item").count(), 1);
      assert.equal(await page.evaluate(() => document.activeElement === document.querySelector(".site-blocking")), true);
      await page.locator("#siteLibraryList button").click();
      await page.locator("#siteUndoBtn").waitFor();
      await page.locator("#siteUndoBtn").click();
      await page.locator("#siteLibraryList button").waitFor();
      assert.equal(await blocking.isChecked(), false);
      assert.equal(context.pages().length, pages);
      assert.equal(await page.locator(".setting-help, summary").count(), 0);
      assert.match(await page.locator('label[for="applyToPlaylists"]').getAttribute("title"), /select yourself/);
    });

    await t.test("site search and undo preserve an edit from another view", async () => {
      await worker.evaluate(() => chrome.storage.sync.set({ uiLanguage: "en", siteLibrary: ["alpha.example", "beta.example"] }));
      await page.goto(`chrome-extension://${id}/options.html`);
      await page.locator("#siteFilter").fill("alpha");
      await page.waitForFunction(() => document.querySelectorAll("#siteLibraryList .site-item").length === 1);
      await page.locator("#siteLibraryList button").click();
      await page.waitForFunction(() => !document.getElementById("siteUndoBtn").hidden);
      await worker.evaluate(() => chrome.storage.sync.set({ siteLibrary: ["beta.example", "gamma.example"] }));
      await page.locator("#siteUndoBtn").click();
      await page.waitForFunction(() => document.getElementById("siteUndoBtn").hidden);
      const sites = await worker.evaluate(async () => (await chrome.storage.sync.get("siteLibrary")).siteLibrary);
      assert.deepEqual(sites.sort(), ["alpha.example", "beta.example", "gamma.example"]);
      assert.equal(await page.locator("#siteFilter").inputValue(), "alpha");
      const repository = "https://github.com/YanGranat/disable-video-autoplay";
      assert.equal(await page.locator('.service-footer a', { hasText: "GitHub" }).getAttribute("href"), repository);
      assert.equal(await page.locator('.service-footer a[data-i18n="reportIssue"]').getAttribute("href"), repository + "/issues");
      const groups = await page.locator("main > section").evaluateAll(nodes => nodes.map(node => node.id));
      assert.equal(groups.indexOf("platforms") + 1, groups.indexOf("siteRules"));
    });

    await t.test("French UI selection persists and updates both settings surfaces", async () => {
      await worker.evaluate(() => chrome.storage.sync.set({
        uiLanguage: "en", siteLibrary: [], siteExclusions: [], allowlist: [],
      }));
      const popup = await context.newPage();
      try {
        await popup.goto(`chrome-extension://${id}/popup.html`);
        await page.goto(`chrome-extension://${id}/options.html`);
        await page.waitForFunction(() => document.documentElement.lang === "en");
        await popup.waitForFunction(() => document.documentElement.lang === "en");
        await page.locator("#uiLanguageBtn").click();
        await page.getByRole("option", { name: "Français", exact: true }).click();
        for (const surface of [popup, page]) {
          await surface.waitForFunction(() => document.documentElement.lang === "fr");
          assert.equal(await surface.locator("#uiLanguageValue").textContent(), "Français");
          assert.equal(await surface.locator("#enabled").getAttribute("aria-label"), "Activé");
        }
        assert.equal(await popup.locator("#newItem").getAttribute("placeholder"), "/@identifiant");
        await popup.locator("#newItem").fill("not a channel");
        await popup.locator("#addBtn").click();
        await popup.waitForFunction(() => !document.getElementById("channelInputError").hidden);
        assert.equal(await popup.locator("#channelInputError").textContent(),
          "Saisissez un @identifiant YouTube ou l’URL d’une chaîne.");
        assert.equal(await page.locator("#siteEmpty").textContent(), "Aucune règle de site pour le moment.");
        for (const [site, count] of [["alpha.example", 1], ["beta.example", 2]]) {
          await page.locator("#siteInput").fill(site);
          await page.locator("#siteAddBtn").click();
          await page.waitForFunction(expected => document.querySelectorAll("#siteLibraryList .site-item").length === expected, count);
        }
        assert.equal(await page.locator("#siteLibraryList button").first().getAttribute("aria-label"),
          "Supprimer alpha.example");
        assert.equal(await worker.evaluate(async () => (await chrome.storage.sync.get("uiLanguage")).uiLanguage), "fr");
        for (const surface of [popup, page]) {
          await surface.reload();
          await surface.waitForFunction(() => document.documentElement.lang === "fr");
        }
      } finally {
        await popup.close();
        await worker.evaluate(() => chrome.storage.sync.set({ uiLanguage: "auto" }));
      }
    });

    await t.test("keyboard focus and forced-color switches remain distinguishable", async () => {
      await page.setViewportSize({ width: 360, height: 600 });
      for (const entry of ["popup", "options"]) {
        await page.goto(`chrome-extension://${id}/${entry}.html`);
        await page.waitForFunction(() => document.getElementById("enabled").checked);
        await page.locator("#uiLanguageBtn").focus();
        await page.keyboard.press("ArrowDown");
        const focus = await page.evaluate(() => {
          const style = getComputedStyle(document.activeElement);
          const root = getComputedStyle(document.documentElement);
          return { outline: style.outlineColor, accent: root.getPropertyValue("--accent").trim(), width: style.outlineWidth };
        });
        assert.equal(focus.outline, "rgb(214, 60, 87)");
        assert.equal(focus.width, "2px");
        await page.keyboard.press("Tab");
        assert.equal(await page.evaluate(() => document.activeElement.id), "enabled");
        assert.equal(await page.locator("#uiLanguageBtn").getAttribute("aria-expanded"), "false");
        await page.locator("#uiLanguageBtn").focus();
        await page.keyboard.press("ArrowDown");
        if (process.env.YTAP_SCREENSHOTS) {
          const directory = path.join(scratch, "ui-test-screenshots");
          fs.mkdirSync(directory, { recursive: true });
          await page.screenshot({ path: path.join(directory, `${entry}-focus.png`) });
        }
        await page.keyboard.press("Escape");
        await page.emulateMedia({ forcedColors: "active" });
        // Media emulation and the existing switch transition are asynchronous.
        await page.waitForFunction(() => matchMedia("(forced-colors: active)").matches
          && getComputedStyle(document.getElementById("enabled").nextElementSibling).backgroundColor
            !== getComputedStyle(document.getElementById("applyToShorts").nextElementSibling).backgroundColor);
        const colors = await page.evaluate(() => ["enabled", "applyToShorts"].map(key =>
          getComputedStyle(document.getElementById(key).nextElementSibling).backgroundColor));
        assert.notEqual(colors[0], colors[1]);
        if (process.env.YTAP_SCREENSHOTS) {
          await page.screenshot({ path: path.join(scratch, "ui-test-screenshots", `${entry}-forced-colors.png`) });
        }
        await page.emulateMedia({ forcedColors: "none" });
      }
    });
  } finally {
    await context?.close();
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(profile), scratch);
    assert.equal(fs.lstatSync(profile).isSymbolicLink(), false);
    fs.rmSync(profile, { recursive: true });
  }
});
