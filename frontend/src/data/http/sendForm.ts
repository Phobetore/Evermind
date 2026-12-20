import { networkFailure, raiseFor } from "./request";

/** How long a sending may stand still before it is given up on. The server waits a minute for the next
 *  byte, then lets go: one that stands still for longer ends nowhere, and nothing tells the browser. */
export const SILENCE_MS = 75_000;

/** Posts a form and says how much of it has gone, which `fetch` cannot: hundreds of megabytes over a
 *  phone's Wi-Fi take minutes. The one request made so, and it answers, refuses and is given up on as
 *  `send` does. */
export async function sendForm(
  path: string, form: FormData, onProgress: (sent: number, total: number) => void, signal: AbortSignal,
): Promise<Response> {
  const resp = await new Promise<Response>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const request = new XMLHttpRequest();
    let silence: ReturnType<typeof setTimeout>;
    const giveUp = () => {
      end(() => reject(signal.reason));
      request.abort();
    };
    const end = (how: () => void) => {
      clearTimeout(silence);
      signal.removeEventListener("abort", giveUp);
      how();
    };
    const lost = () => end(() => reject(networkFailure(new TypeError("The files got no answer."))));
    const stillGoing = () => {
      clearTimeout(silence);
      silence = setTimeout(() => {
        lost();
        request.abort();
      }, SILENCE_MS);
    };
    signal.addEventListener("abort", giveUp);
    request.upload.addEventListener("progress", ({ loaded, total }) => {
      stillGoing();
      onProgress(loaded, total);
    });
    request.addEventListener("error", lost);
    request.addEventListener("load", () => end(() => resolve(new Response(request.responseText || null, {
      status: request.status, headers: { "Retry-After": request.getResponseHeader("Retry-After") ?? "" },
    }))));
    request.open("POST", path);
    request.send(form);
    stillGoing();
  });
  if (!resp.ok) await raiseFor(resp);
  return resp;
}
