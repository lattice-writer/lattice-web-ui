// A local stand-in for the model behind the Agent's CLI: an OpenAI Responses
// endpoint that answers every turn with GATEWAY-OK. It shows that a turn goes
// from the browser through the gateway to the host's CLI and back; it says
// nothing about what a real model would answer.
//   node model-stand-in.mjs <port>
import http from "node:http";

const port = Number(process.argv[2]);
const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };

http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.method !== "POST" || !req.url.endsWith("/responses")) {
      res.writeHead(req.url.endsWith("/models") ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [], models: [] }));
      return;
    }
    console.log("answered one model request");
    const id = `resp_${Date.now()}`;
    const item = { type: "message", role: "assistant", id: `msg_${id}`, content: [{ type: "output_text", text: "GATEWAY-OK" }] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, usage } },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
}).listen(port, "127.0.0.1", () => console.log(`model stand-in on 127.0.0.1:${port}`));
