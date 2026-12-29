/**
 * Player recognition and compatibility profiles. No playback permissions,
 * timers or media actions. Host predicates include related-frame ownership.
 */
/* exported YTAPPlayerDom */
const YTAPPlayerDom = Object.freeze({
  create({ document, isTwitchHost, isKickHost, isOtherSite, currentYouTubeVideoId = () => "" }) {
    const YOUTUBE_PLAYER_SELECTORS = ["#movie_player", ".html5-video-player", "ytd-player"];
    const YOUTUBE_CUSTOM_CONTROLS = ["ytm-custom-control", "ytm-watch-player-controls"];
    const YOUTUBE_CUSTOM_CONTAINER = YOUTUBE_CUSTOM_CONTROLS.join(", ");
    const TWITCH_PLAYER_SELECTORS = [
      "[data-a-target='player-container']",
      ".video-player",
      ".video-player__container",
      ".player-overlay",
      ".player-root",
    ];
    const KICK_PLAYER_SELECTORS = [
      "#injected-embedded-channel-player-video",
      ".video-player",
      ".player-container",
      ".player-root",
      ".player",
      "[data-testid='player']",
      "[data-test='player']",
      "[data-a-target='player-container']",
    ];
    const KICK_PLAYER_CONTAINER = KICK_PLAYER_SELECTORS.join(", ");

    function streamPlayer(node) {
      if (!isTwitchHost() && !isKickHost()) return null;
      const selector = isKickHost() ? KICK_PLAYER_CONTAINER : TWITCH_PLAYER_SELECTORS.join(", ");
      const root = node?.closest?.(selector);
      return root?.tagName !== "VIDEO" && root?.querySelectorAll ? root : null;
    }

    // Recognition, blocked-play result and input ownership describe one player
    // contract. Keep them together when introducing another controller variant.
    const profiles = Object.freeze({
      youtubeClassic: Object.freeze({
        id: "youtube-classic", blockedPlay: "deny-youtube", inputMode: "delegate",
        isOnPlayer: (path) => isInPlayer(path, YOUTUBE_PLAYER_SELECTORS),
        isOnPlayControl: isClassicYouTubePlayControl,
        isNonPlayControl: isClassicYouTubeNonPlayControl,
      }),
      youtubeCustom: Object.freeze({
        id: "youtube-custom", blockedPlay: "deny-youtube", inputMode: "delegate",
        isOnPlayer: isCustomYouTubePlayControl, isOnPlayControl: isCustomYouTubePlayControl,
        isNonPlayControl: (path) => !isCustomYouTubePlayControl(path),
      }),
      twitch: Object.freeze({
        id: "twitch", blockedPlay: "acknowledge-twitch", inputMode: "fallback",
        isOnPlayer: (path) => isInPlayer(path, TWITCH_PLAYER_SELECTORS),
        isOnPlayControl: isTwitchPlayControl,
        isNonPlayControl: isTwitchNonPlayControl,
      }),
      kick: Object.freeze({
        id: "kick", blockedPlay: "native-pause", inputMode: "fallback",
        isOnPlayer: (path) => isInPlayer(path, KICK_PLAYER_SELECTORS),
        isOnPlayControl: isKickPlayControl,
        isNonPlayControl: isKickNonPlayControl,
      }),
      generic: Object.freeze({
        id: "generic", blockedPlay: "native-pause", inputMode: "fallback",
        isOnPlayer: isGenericPlaybackSurface,
        isOnPlayControl: isGenericPlayControlPath,
      }),
    });

    function platformProfile() {
      if (isTwitchHost()) return profiles.twitch;
      if (isKickHost()) return profiles.kick;
      if (isOtherSite()) return profiles.generic;
      return profiles.youtubeClassic;
    }

    function profileForInput(path) {
      const profile = platformProfile();
      return profile === profiles.youtubeClassic && isYouTubeCustomControlPath(path)
        ? profiles.youtubeCustom : profile;
    }

    // Query live DOM, not a cached startup flag: controls can mount after play()
    // was held for settings. Input uses its exact path, not unrelated controls.
    function profileForPlayback() {
      const profile = platformProfile();
      return profile === profiles.youtubeClassic && document.querySelector(YOUTUBE_CUSTOM_CONTAINER)
        ? profiles.youtubeCustom : profile;
    }

    function youtubeContentState(video) {
      if (isOtherSite() || isTwitchHost() || isKickHost()) return "unknown";
      const expected = currentYouTubeVideoId();
      if (!expected) return "unknown";
      try {
        // Read only the controller owning this element. Missing metadata is not
        // evidence of stale content, and ad playback remains controller-owned.
        const player = video.closest?.("#movie_player");
        if (!player || player.classList?.contains("ad-showing")) return "unknown";
        const actual = player.getVideoData?.()?.video_id;
        if (typeof actual !== "string" || !actual) return "unknown";
        return actual === expected ? "current" : "stale";
      } catch {
        return "unknown";
      }
    }

    function youtubeDiagnosticState(video) {
      let adShowing = "unknown";
      if (isOtherSite() || isTwitchHost() || isKickHost()) return { adShowing, content: "unknown" };
      try {
        const player = video.closest?.("#movie_player");
        if (player?.classList?.contains) {
          const value = player.classList.contains("ad-showing");
          if (typeof value === "boolean") adShowing = value;
        }
      } catch {}
      return { adShowing, content: youtubeContentState(video) };
    }

    function nodeMatches(n, selectors) {
      if (!n || n.nodeType !== 1 || !n.matches) return false;
      return selectors.some((sel) => {
        try {
          return n.matches(sel);
        } catch {
          return false;
        }
      });
    }

    function isOnPlayer(path) {
      return profileForInput(path).isOnPlayer(path);
    }

    function isInPlayer(path, selectors) {
      const containerSelector = selectors.join(",");
      return path.some(
        (n) =>
          n &&
          n.nodeType === 1 &&
          (n.tagName === "VIDEO" ||
            nodeMatches(n, selectors) ||
            n.closest?.(containerSelector))
      );
    }

    function isOnPlayControl(path) {
      return profileForInput(path).isOnPlayControl(path);
    }

    function isNonPlayControlPath(path) {
      const profile = profileForInput(path);
      return profile.isNonPlayControl
        ? profile.isNonPlayControl(path)
        : isGenericNonPlayControlPath(path);
    }

    function isClassicYouTubeNonPlayControl(path) {
      if (isClassicYouTubePlayControl(path)) return false;
      const controls = [".ytp-chrome-bottom", ".ytp-chrome-top", ".ytp-popup", ".ytp-settings-menu"];
      // Standalone controls, including miniplayer actions, need not be inside
      // the chrome bars. Only explicit Play controls may take over their input.
      return path.some((node) => node?.nodeType === 1
        && (["BUTTON", "INPUT", "SELECT", "TEXTAREA"].includes(node.tagName)
          || node.getAttribute?.("role") === "button"
          || (node.tagName === "A" && node.getAttribute?.("href") != null)
          || nodeMatches(node, controls) || node.closest?.(controls.join(", "))));
    }

    function twitchButton(path) {
      return path.find(node => node?.nodeType === 1 && (node.tagName === "BUTTON"
        || node.getAttribute?.("role") === "button" || node.classList?.contains("player-controls__control")));
    }

    function isTwitchPlaybackButton(button) {
      if (!button?.closest?.(TWITCH_PLAYER_SELECTORS.join(","))) return false;
      // All toolbar targets start with "player-", including mute and settings.
      const target = button.getAttribute?.("data-a-target");
      if (target) return /^player-(play-pause|play|pause)-button$/.test(target);
      return isGenericPlayControlPath([button]);
    }

    function isTwitchPlayControl(path) {
      return isTwitchPlaybackButton(twitchButton(path));
    }

    function isTwitchAudioControl(node) {
      return /^player-(mute-unmute|volume)(-|$)/.test(node?.getAttribute?.("data-a-target") || "");
    }

    function isTwitchNonPlayControl(path) {
      if (isGenericNonPlayControlPath(path) || path.some(isTwitchAudioControl)) return true;
      const button = twitchButton(path);
      return !!button && !isTwitchPlaybackButton(button);
    }

    function isKickPlayControl(path) {
      const button = path.find(isButton);
      return !!button?.closest?.(KICK_PLAYER_CONTAINER) && isGenericPlayControlPath([button]);
    }

    function isKickNonPlayControl(path) {
      if (isGenericNonPlayControlPath(path)) return true;
      const button = path.find(isButton);
      if (!button || isGenericPlayControlPath([button])) return false;
      // The portal also has an icon-only Play button. Keep it site-controlled,
      // but don't treat a labelled toolbar action as a playback surface.
      return !!(button.getAttribute?.("aria-label") || button.getAttribute?.("title")
        || button.getAttribute?.("data-test") || button.getAttribute?.("data-a-target"));
    }

    function isCustomYouTubePlayControl(path) {
      // YouTube's custom overlay is a sibling of #movie_player. Only its exact
      // playback buttons express Play intent; revealing controls or opening
      // settings must remain under the site's controller without starting media.
      return isYouTubeCustomControlPath(path) && path.some((node) => node?.nodeType === 1
        && (node.classList?.contains("player-control-play-pause-icon")
          || node.classList?.contains("ytmCuedOverlayPlayButton")));
    }

    function isClassicYouTubePlayControl(path) {
      return path.some(
        (n) =>
          n &&
          n.nodeType === 1 &&
          (n.classList?.contains("ytp-play-button") ||
            n.classList?.contains("ytp-large-play-button") ||
            n.getAttribute?.("aria-keyshortcuts") === "k" ||
            (n.id === "play-pause-button" && n.closest?.("ytmusic-player-bar")))
      );
    }

    function isYouTubeCustomControlPath(path) {
      return path.some((node) => node?.nodeType === 1
        && (nodeMatches(node, YOUTUBE_CUSTOM_CONTROLS)
          || node.closest?.(YOUTUBE_CUSTOM_CONTAINER)));
    }

    // An IMA preroll uses a separate media element. Match its bridge and
    // the single underlying content video while the ad layer is still visible.
    function prerollContent(ad) {
      for (let layer = ad.parentElement; layer && layer !== document.body; layer = layer.parentElement) {
        let player = layer.parentElement;
        if (!player || player === document.body) break;
        if (!Array.from(layer.children).some(child => child.tagName === "IFRAME"
          && child.src.startsWith("https://imasdk.googleapis.com/js/core/bridge"))) continue;
        // The bridge may be nested in a separate ad slot. Never search
        // beyond that slot's player or through the entire document.
        const outsideLayer = el => !layer.contains(el);
        let content = Array.from(player.querySelectorAll("video")).filter(outsideLayer);
        if (!content.length && player.parentElement && player.parentElement !== document.body) {
          player = player.parentElement;
          content = Array.from(player.querySelectorAll("video")).filter(outsideLayer);
        }
        if (content.length !== 1) return null;
        const video = content[0];
        if (!video.paused || !video.currentSrc) return null;
        const rect = video.getBoundingClientRect();
        const cover = ad.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (!rect.width || !rect.height || x < cover.left || x >= cover.right || y < cover.top || y >= cover.bottom) return null;
        return { video, player, layer };
      }
      return null;
    }

    function genericGesturePathSummary(path) {
      const elements = path
        .slice(0, 6)
        .filter((node) => node && node.nodeType === 1);
      const interactive = elements.find((node) => {
        const role = (node.getAttribute?.("role") || "").toLowerCase();
        return node.tagName === "BUTTON" || role === "button";
      }) || null;
      const attributes = interactive
        ? ["aria-label", "title", "data-action", "data-testid", "data-test"]
          .filter((name) => interactive.hasAttribute?.(name) || !!interactive.getAttribute?.(name))
        : [];
      const rawRole = (interactive?.getAttribute?.("role") || "").toLowerCase();
      const safeRoles = new Set(["button", "checkbox", "menuitem", "radio", "slider", "switch", "tab"]);
      const role = !rawRole ? "native" : safeRoles.has(rawRole) ? rawRole : "other";
      return {
        path: elements.map((node) => String(node.tagName || "element").toLowerCase()).join(">") || "none",
        interactive: interactive ? `${String(interactive.tagName).toLowerCase()}:${role}` : "none",
        attributes: attributes.join(",") || "none",
        playLike: isGenericPlayControlPath(path),
        nonPlayLike: isGenericNonPlayControlPath(path),
      };
    }

    function clickLooksLikePlaybackIntent(e, path, video) {
      if (!video || isNonPlayControlPath(path)) return false;
      if (isKickHost() && !isOnPlayControl(path) && !isGenericPlayControlPath(path)) {
        // Kick uses icon-only buttons for both Play and other controls. Recognizing
        // their player permits site-owned Play, but does not justify our own retry.
        const unknownButton = path.some((node) => node?.nodeType === 1
          && (node.tagName === "BUTTON" || node.getAttribute?.("role") === "button"));
        if (unknownButton) return false;
      }
      if (!isOtherSite() || isGenericPlayControlPath(path)) return true;
      if (!isGenericPlaybackSurface(path)) return false;

      const x = e?.clientX;
      const y = e?.clientY;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      const rect = video.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return false;

      // A geometry-only click near the bottom is probably seek/volume/settings.
      // Explicitly labelled Play controls remain valid there through the branch above.
      const controlsHeight = Math.min(64, Math.max(28, rect.height * 0.16));
      return y < rect.bottom - controlsHeight;
    }

    function isGenericPlaybackSurface(path) {
      const target = path.find(node => node?.nodeType === 1);
      if (!target || target.isContentEditable) return false;
      if (target.tagName === "VIDEO") return true;
      const role = target.getAttribute?.("role") || "";
      if (target.tagName !== "DIV" || (role && role !== "presentation" && role !== "none")
        || target.textContent?.trim()) return false;
      // An empty controller surface can toggle playback; arbitrary text and
      // controls overlapping the video do not acquire that action by geometry.
      return typeof target.className === "string" && target.className.split(/\s+/).includes("player-overlay");
    }

    // An icon without a label is ambiguous. Only its own synchronous
    // handler may start the single video under it. Never schedule a retry.
    function iconButtonTarget(event, path) {
      const control = path.find(isButton);
      if (!control || !control.querySelector?.("svg") || control.textContent?.trim()
        || control.getAttribute("aria-label") || control.getAttribute("title")
        || isGenericNonPlayControlPath(path) || isGenericPlayControlPath(path)) return null;
      for (const owner of path.slice(path.indexOf(control) + 1, 7)) {
        if (owner?.tagName === "BODY" || owner?.tagName === "HTML") break;
        const videos = owner?.querySelectorAll?.("video");
        if (!videos?.length) continue;
        if (videos.length !== 1) return null;
        const video = videos[0];
        const rect = video.getBoundingClientRect();
        const box = control.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return null;
        return { owner, video, control, event };
      }
      return null;
    }

    function genericControllerTarget(event, path) {
      const leaf = path.findIndex(node => node?.nodeType === 1);
      if (leaf < 0 || path[leaf].isContentEditable) return null;
      if (path[leaf].tagName !== "PJSDIV") return iconButtonTarget(event, path);
      if (isGenericNonPlayControlPath(path)) return null;
      const { clientX: x, clientY: y } = event;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

      // PlayerJS uses unlabelled custom elements for its controller. Walk
      // only the controller layers and their immediate mounting container.
      for (let i = leaf; i < path.length; i++) {
        const owner = path[i];
        const layer = owner?.tagName === "PJSDIV";
        if (!layer && owner?.tagName !== "DIV") break;
        const videos = owner.querySelectorAll?.("video");
        if (videos?.length > 1) return null;
        if (videos?.length === 1) {
          const video = videos[0];
          const rect = video.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0
            && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) {
            return { owner, video, control: path[leaf] };
          }
          return null;
        }
        if (!layer) break;
      }
      return null;
    }

    function isButton(node) {
      return node?.nodeType === 1 && (node.tagName === "BUTTON" || node.getAttribute?.("role") === "button");
    }

    function genericControlText(node) {
      if (!node || node.nodeType !== 1) return "";
      const values = [
        node.getAttribute?.("aria-label"),
        node.getAttribute?.("title"),
        node.getAttribute?.("data-action"),
        node.getAttribute?.("data-plyr"),
        node.getAttribute?.("data-testid"),
        node.getAttribute?.("data-test"),
        node.getAttribute?.("data-a-target"),
        node.id,
        typeof node.className === "string" ? node.className : "",
      ];
      if (isButton(node)) {
        const label = node.textContent?.trim();
        if (label && label.length <= 64) values.push(label);
      }
      return values.filter(Boolean).join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    }

    function isAudioControlPath(path) {
      return (isTwitchHost() && path.some(isTwitchAudioControl))
        || path.slice(0, 6).some((node) => /mute|volume/i.test(genericControlText(node)));
    }

    function isGenericPlayControlPath(path) {
      // A wrapper such as .play-area describes the player, not a nested button.
      const buttonIndex = path.findIndex(isButton);
      for (let index = 0; index < path.length && index < 6; index += 1) {
        if (buttonIndex >= 0 && index > buttonIndex) break;
        const node = path[index];
        if (node?.tagName === "BODY" || node?.tagName === "HTML") break;
        const text = genericControlText(node);
        if (!text) continue;
        const role = (node.getAttribute?.("role") || "").toLowerCase();
        const closeToTargetOrInteractive = index <= 2 || node.tagName === "BUTTON" || role === "button";
        if (!closeToTargetOrInteractive) continue;
        if (/(^|[\s_-])(badge|store|download)([\s_-]|$)/i.test(text)) continue;
        if (nodeMatches(node, [".plyr__control--overlaid", ".jw-icon-playback"])) return true;
        const looksLikePlay = /(^|[\s_-])(playpause|playpausetoggle|toggleplay|togglepause|play|pause|resume|replay)([\s_-]|$)/i.test(text)
          || /(^|[\s_-])(?:start|watch)[\s_-]+(?:video|movie|stream|playback)([\s_-]|$)/i.test(text)
          || text.includes("воспроиз")
          || text.includes("смотреть")
          || text.includes("пауза");
        if (looksLikePlay || (isButton(node)
          && /(^|[\s_-])(abspielen|wiedergabe|reproducir|lire|lecture|відтворити|відтворення)([\s_-]|$)/.test(text))) return true;
      }
      return false;
    }

    function hasNonPlaybackLabel(node) {
      const text = genericControlText(node);
      return /(^|[\s_-])(volume|mute|unmute|settings|gear|quality|subtitle|caption|fullscreen|pip|seek|progress|timeline|scrub|speed|rate)([\s_-]|$)/i.test(text)
        || /(^|[\s_-])(close|dismiss|menu|cookie|cookies|consent|accept|reject)([\s_-]|$)/.test(text)
        || ["громк", "настрой", "качеств", "субтитр", "полный экран"].some((label) => text.includes(label));
    }

    function isNavigationLink(node) {
      if (node.tagName !== "A") return false;
      const href = (node.getAttribute?.("href") || "").trim();
      return !!href && !href.startsWith("#") && !/^javascript:/i.test(href);
    }

    function isGenericNonPlayControlPath(path) {
      // A click-to-load poster belongs to its future frame, not a video in
      // this document. It must not leave a pending page-level Play grant.
      if (path.some(node => node?.tagName === "LITE-YOUTUBE")) return true;
      for (let index = 0; index < path.length && index < 6; index += 1) {
        const node = path[index];
        if (!node || node.nodeType !== 1) continue;
        if (node.tagName === "BODY" || node.tagName === "HTML") break;
        if (["INPUT", "SELECT", "TEXTAREA"].includes(node.tagName)) return true;
        if (isNavigationLink(node)) return true;
        const role = (node.getAttribute?.("role") || "").toLowerCase();
        if (["slider", "menuitem", "checkbox", "switch", "link"].includes(role)) return true;
        const closeToTargetOrInteractive = index <= 2 || node.tagName === "BUTTON" || !!role;
        if (!closeToTargetOrInteractive) continue;
        if (hasNonPlaybackLabel(node)) {
          // Capabilities such as plyr--fullscreen-enabled describe the whole
          // player, not the control that was activated.
          if (index > 0 && !isButton(node) && node.querySelector?.("video")) break;
          return true;
        }
        if (isButton(node)) break;
      }
      return false;
    }

    return Object.freeze({
      isOnPlayer, isOnPlayControl, isNonPlayControlPath, isAudioControlPath, profileForInput, profileForPlayback, youtubeContentState, youtubeDiagnosticState, genericGesturePathSummary, clickLooksLikePlaybackIntent,
      isGenericPlayControlPath, isGenericNonPlayControlPath, genericControllerTarget, prerollContent, streamPlayer,
      isKickPlayerFocused: (node) => !!node?.closest?.(KICK_PLAYER_CONTAINER),
    });
  },
});
