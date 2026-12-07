// Optional, provider-agnostic LLM client (OpenAI-compatible chat completions API).
// Disabled by default: with LLM_PROVIDER unset, every agent uses its deterministic heuristics.
//
//   LLM_PROVIDER=openai-compatible
//   LLM_BASE_URL=https://<client-approved-endpoint>/v1
//   LLM_API_KEY=<set in .env, never commit>
//   LLM_MODEL=<model name>
//
// Only send anonymised client data to a client-approved endpoint.
const { log } = require("../../API/utilities/logger");

const REQUEST_TIMEOUT_MS = 30000;

function isAllowedUrl(baseUrl) {
  try {
    const url = new URL(baseUrl);
    const isLocal = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
    return url.protocol === "https:" || (url.protocol === "http:" && isLocal);
  } catch (error) {
    return false;
  }
}

function createLlmClient(env = process.env) {
  const provider = (env.LLM_PROVIDER || "none").toLowerCase();
  const disabled = (reason) => {
    if (reason) log(`LLM disabled: ${reason}. Using heuristic mode.`);
    return { enabled: false, mode: "heuristic", completeJson: async () => null };
  };

  if (provider === "none") return disabled();
  if (provider !== "openai-compatible") return disabled(`unsupported LLM_PROVIDER "${provider}"`);
  if (!env.LLM_BASE_URL || !env.LLM_API_KEY || !env.LLM_MODEL) {
    return disabled("LLM_BASE_URL, LLM_API_KEY and LLM_MODEL must all be set");
  }
  if (!isAllowedUrl(env.LLM_BASE_URL)) {
    return disabled("LLM_BASE_URL must use https (http is allowed only for localhost)");
  }

  const endpoint = `${env.LLM_BASE_URL.replace(/\/+$/, "")}/chat/completions`;

  async function completeJson(system, user) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.LLM_API_KEY}`,
        },
        body: JSON.stringify({
          model: env.LLM_MODEL,
          temperature: 0.2,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        log(`LLM request failed with status ${response.status}. Falling back to heuristics for this step.`);
        return null;
      }
      const body = await response.json();
      const content = body && body.choices && body.choices[0] && body.choices[0].message.content;
      return parseJsonLoose(content);
    } catch (error) {
      log(`LLM request error (${error.name}). Falling back to heuristics for this step.`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return { enabled: true, mode: `llm:${env.LLM_MODEL}`, completeJson };
}

// Models often wrap JSON in code fences or add prose; extract the first JSON value safely.
function parseJsonLoose(content) {
  if (!content || typeof content !== "string") return null;
  const cleaned = content.replace(/```(?:json)?/gi, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    const match = cleaned.match(/[\[{][\s\S]*[\]}]/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (innerError) {
      return null;
    }
  }
}

module.exports = { createLlmClient, parseJsonLoose, isAllowedUrl };
