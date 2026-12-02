/** Convert provider diagnostics into actionable messages without forwarding OAuth links or codes. */
export function cliAuthHint(runtime: string, diagnostic: string): string | undefined {
  const text = diagnostic.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  if (/user location is not supported|not available in (?:your|this) (?:region|country)/i.test(text))
    return "服务地区不可用（FAILED_PRECONDITION）。请确认当前地区受供应商支持，或为成员选择其他运行时。";
  const forbidden = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|code)[: (=]+403\b|\b403 Forbidden\b/i.test(text);
  if (!forbidden && !/(?:^|\n)\s*(?:error:\s*)?not logged in\b|\b(?:unauthenticated|FatalAuthenticationError)\b|manual authorization is required|(?:enter|paste)(?: the| your)? (?:authorization|authentication|verification) code|https:\/\/accounts\.google\.com\/o\/oauth2\/|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|code)[: (=]+401\b|\b401 Unauthorized\b/i.test(text)) return;
  const reason = forbidden ? "访问被拒绝，请检查账号权限。" : "CLI 需要登录。";
  if (runtime === "cli:claude") return reason + "请在终端运行 claude auth login，完成后重试。";
  if (runtime === "cli:gemini") return reason + "请在交互式终端启动 gemini 并完成登录，随后重试。";
  if (runtime === "agy") return reason + "请在终端打开 agy，确认登录状态后重试。";
  return reason + "请在交互式终端完成该 CLI 的身份验证后重试。";
}
