// Lane 1 only, never committed to a branch that is pushed. Runs in the page: people who chat, raise hands and draw without a pause, and what each of them has seen.
export const work = ([who, role, base, slow]) => {
  const client = window.clients[who];
  const mine = { chat: [], hand: null, handFailed: [], board: [], boardFailed: [], elements: new Map(), stop: false, left: false };
  (window.work ??= {})[who] = mine;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const transport = client.whiteboard.transport();
  let scene;
  transport.subscribe((event) => {
    if (event.type !== "snapshot" && event.type !== "update") return;
    scene = event.sceneId;
    if (event.type === "snapshot") mine.elements.clear();
    for (const element of event.elements) mine.elements.set(element.id, element.isDeleted === true);
  });
  transport.startSceneSubscription().catch((e) => mine.boardFailed.push([Date.now(), "subscribe", String(e)]));
  const chat = async () => {
    for (let n = 0; !mine.stop; n++) {
      const entry = { text: `${who}#${n}`, at: Date.now(), result: "pending" };
      mine.chat.push(entry);
      client.chat.send({ text: entry.text }).then(
        () => (entry.result = "ok"),
        (e) => (entry.result = String(e.code ?? e)),
      );
      await wait(3000 * slow);
    }
  };
  const hand = async () => {
    for (let up = true; !mine.stop; up = !up) {
      await (up ? client.participants.raiseHand() : client.participants.lowerHand()).then(
        () => (mine.hand = up),
        (e) => mine.handFailed.push([Date.now(), up, String(e.code ?? e)]),
      );
      await wait(1500 * slow);
    }
  };
  const draw = async () => {
    while (!scene) await wait(100);
    while (!mine.stop) {
      const id = crypto.randomUUID();
      const element = { id, type: "freedraw", version: 1, versionNonce: 7, index: "a0", isDeleted: false, payload: { ...base, points: [[0, 0], [5, 5]] } };
      transport.submitUpdate({ sceneId: scene, syncAll: false, elements: [element] }).then(
        () => mine.board.push(id),
        (e) => mine.boardFailed.push([Date.now(), id, String(e.code ?? e)]),
      );
      await wait(1000 * slow);
    }
  };
  if (role !== "read") chat();
  if (role === "hand") hand();
  if (role === "draw") draw();
};

export const rest = () => {
  for (const mine of Object.values(window.work ?? {})) mine.stop = true;
};

export const tally = async () => {
  const out = [];
  for (const [who, mine] of Object.entries(window.work ?? {})) {
    const client = window.clients[who];
    for (let n = 0; n < 40 && !mine.left && client.getSnapshot().chat.pagination.hasOlder; n++) await client.chat.loadOlder().catch(() => {});
    const { chat, participants, connection } = client.getSnapshot();
    out.push({
      who,
      left: mine.left,
      live: connection.status,
      sent: mine.chat,
      texts: chat.messages.map((m) => m.text),
      pending: chat.pendingSends.length,
      hand: mine.hand,
      handFailed: mine.handFailed,
      roster: participants.roster.map((p) => [p.displayName, p.handRaised]).sort(),
      drew: mine.board,
      boardFailed: mine.boardFailed,
      elements: [...mine.elements.keys()].sort(),
    });
  }
  return out;
};
