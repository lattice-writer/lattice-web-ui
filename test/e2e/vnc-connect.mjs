// The smallest VNC client the sign-in journey needs: authenticate, start a
// session, hang up.
import { createCipheriv } from "node:crypto";
import { connect } from "node:net";

/** VNC's DES key is the password with the bits of every byte reversed. */
function response(password, challenge) {
  const key = Buffer.alloc(8);
  Buffer.from(password, "latin1").copy(key);
  for (let i = 0; i < 8; i++) key[i] = parseInt(key[i].toString(2).padStart(8, "0").split("").reverse().join(""), 2);
  // Three equal keys make triple DES plain DES, which OpenSSL 3 keeps out of reach.
  const cipher = createCipheriv("des-ede3-ecb", Buffer.concat([key, key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

export async function connectAndDisconnect(port, password) {
  const socket = connect(port, "127.0.0.1");
  socket.setTimeout(20_000, () => socket.destroy(new Error("the VNC server went quiet")));
  const chunks = socket[Symbol.asyncIterator]();
  let received = Buffer.alloc(0);
  async function read(length) {
    while (received.length < length) {
      const { value, done } = await chunks.next();
      if (done) throw new Error("the VNC server hung up");
      received = Buffer.concat([received, value]);
    }
    const head = received.subarray(0, length);
    received = received.subarray(length);
    return head;
  }
  try {
    await read(12);
    socket.write("RFB 003.008\n");
    const types = await read((await read(1))[0]);
    if (!types.includes(2)) throw new Error("the VNC server asks no password");
    socket.write(Buffer.from([2]));
    socket.write(response(password, await read(16)));
    if ((await read(4)).readUInt32BE() !== 0) throw new Error("the VNC server refused the password");
    socket.write(Buffer.from([1])); // shared
    const init = await read(24);
    await read(init.readUInt32BE(20)); // the desktop's name
  } finally {
    socket.destroy();
  }
}
