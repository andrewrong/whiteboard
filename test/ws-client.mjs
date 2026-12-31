// A WebSocket client that queues messages so a test can await them in order.
export async function connect(base, query = '') {
  const socket = new WebSocket(`${base.replace('http', 'ws')}/ws${query}`);
  const queue = [];
  let wake = () => {};
  socket.addEventListener('message', (event) => {
    queue.push(JSON.parse(event.data));
    wake();
  });
  // Resolves with the first message of one of these types, dropping the ones before it.
  async function next(...types) {
    for (;;) {
      while (queue.length) {
        const message = queue.shift();
        if (types.includes(message.type)) return message;
      }
      await new Promise((resolve) => (wake = resolve));
    }
  }
  await next('welcome');
  return {
    next,
    send: (message) => socket.send(JSON.stringify(message)),
    close: () => socket.close(),
  };
}
