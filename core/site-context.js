/* exported YTAPSiteContext */
const YTAPSiteContext = (() => {
  function matchesHostname(host, domain) {
    return host === domain || host.endsWith(`.${domain}`);
  }
  function platform(host) {
    if (host === "music.youtube.com") return "youtube-music";
    if (matchesHostname(host, "youtube.com") || matchesHostname(host, "youtube-nocookie.com")) return "youtube";
    if (matchesHostname(host, "twitch.tv")) return "twitch";
    if (matchesHostname(host, "kick.com")) return "kick";
    return "other";
  }
  function watchIdentity(pathname, search) {
    try {
      const params = new URLSearchParams(search || "");
      return `${pathname}?v=${params.get("v") || ""}&list=${params.get("list") || ""}`;
    } catch {
      return pathname + search;
    }
  }
  function autoplayEmbedId(url) {
    try {
      const target = new URL(url);
      if (!/^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com$/.test(target.origin)
        || target.searchParams.get("autoplay") !== "1") return "";
      return /^\/embed\/([\w-]{11})\/?$/.exec(target.pathname)?.[1] || "";
    } catch { return ""; }
  }
  return Object.freeze({ matchesHostname, platform, watchIdentity, autoplayEmbedId });
})();
