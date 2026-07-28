// PJS / SIA / YIAstore — selective HTTP proxy
// Hosted on VPS so laptop can be off.
// Proxy target: 111.68.25.190:10250
// Non-matching hosts: DIRECT

function FindProxyForURL(url, host) {
  if (!host) return "DIRECT";
  host = host.toLowerCase();

  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return "DIRECT";
  }

  if (
    shExpMatch(host, "*.pjs") ||
    shExpMatch(host, "pjs.*") ||
    host === "pjs" ||
    shExpMatch(host, "*.yia") ||
    shExpMatch(host, "yia.*") ||
    shExpMatch(host, "*.yiastore") ||
    shExpMatch(host, "*yiastore*") ||
    shExpMatch(host, "sia.*") ||
    shExpMatch(host, "*.jog01") ||
    shExpMatch(host, "*.jog02") ||
    shExpMatch(host, "ena.*") ||
    shExpMatch(host, "pos.*") ||
    shExpMatch(host, "*pjspabrik*") ||
    shExpMatch(host, "admin.pjs") ||
    shExpMatch(host, "proxy.pjs") ||
    shExpMatch(host, "cctv.*")
  ) {
    return "PROXY 111.68.25.190:10250";
  }

  return "DIRECT";
}
