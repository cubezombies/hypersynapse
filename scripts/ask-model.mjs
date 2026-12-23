// What the trials share: where the model is, and how it is asked.
const ANSWER_MS = 10 * 60_000;

/** The model's base address. Anything but this computer is refused unless the caller was told to allow it. */
export function modelUrl(text, allowRemote, refuse) {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || !/^https?:$/.test(url.protocol)) return refuse(`${text} is not a web address`);
  const here = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (!here && !allowRemote) return refuse(`${url.hostname} is not this computer. The memories are made up, but if you want to send them there, add --allow-remote.`);
  return url;
}

/** One prompt to a server that speaks the OpenAI chat format. A key, if it needs one, comes from TRIAL_API_KEY. */
export async function askModel(url, model, prompt) {
  const res = await fetch(`${url.href.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    redirect: 'error', // a local server must not pass the memories on
    signal: AbortSignal.timeout(ANSWER_MS),
    headers: { 'content-type': 'application/json', ...(process.env.TRIAL_API_KEY && { authorization: `Bearer ${process.env.TRIAL_API_KEY}` }) },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] })
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`the model's server answered ${res.status}: ${text.slice(0, 500)}`);
  const reply = JSON.parse(text)?.choices?.[0]?.message?.content;
  if (typeof reply !== 'string') throw new Error('the reply is not in the OpenAI chat format');
  return reply;
}
