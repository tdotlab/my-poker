const connect = require('socket.io-client');
const { server, io } = require('../../src/app.js');

let port;
let clients = [];

beforeAll((done) => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  server.listen(0, () => {
    port = server.address().port;
    done();
  });
});

afterEach(() => {
  clients.forEach((client) => client.socket.close());
  clients = [];
});

afterAll((done) => {
  console.log.mockRestore();
  io.close(done);
});

// A client that remembers everything it is sent and can wait for the next event.
const newClient = () => {
  const socket = connect(`http://localhost:${port}`, { forceNew: true, transports: ['websocket'] });
  const client = { socket, seen: [], waiting: [] };
  const receive = socket.onevent;
  socket.onevent = function onevent(packet) {
    const [name, data] = packet.data;
    client.seen.push({ name, data });
    client.waiting = client.waiting.filter((waiter) => !waiter(name, data));
    receive.call(this, packet);
  };
  client.next = (wanted, check = () => true) => new Promise((resolve) => {
    client.waiting.push((name, data) => {
      if (name !== wanted || !check(data)) return false;
      resolve(data);
      return true;
    });
  });
  client.ask = (event, data, wanted, check) => {
    const answer = client.next(wanted, check);
    socket.emit(event, data);
    return answer;
  };
  clients.push(client);
  return client;
};

// The server answers in order, so anything sent before this has been handled.
const settle = (client) => client.ask('join', {}, 'joinRoom');

const table = async (...names) => {
  const [host, ...guests] = names.map(newClient);
  const { code } = await host.ask('host', { username: names[0] }, 'hostRoom');
  for (const [index, guest] of guests.entries()) {
    const joined = await guest.ask('join', { username: names[index + 1], code }, 'joinRoom');
    expect(joined.ok).toBe(true);
  }
  return { code, players: [host, ...guests] };
};

const latest = (client, name) => client.seen.filter((entry) => entry.name === name).pop().data;

test('only the host can start the table', async () => {
  const { code, players: [host, guest] } = await table('Ann', 'Ben');
  const stranger = newClient();
  guest.socket.emit('startGame', { code });
  stranger.socket.emit('startGame', { code });
  await settle(guest);
  await settle(stranger);
  expect(host.seen.some((entry) => entry.name === 'gameBegin')).toBe(false);
  await host.ask('startGame', { code }, 'rerender');
});

test('a client never receives another player\'s cards during a hand', async () => {
  const { code, players: [host, guest] } = await table('Ann', 'Ben');
  await host.ask('startGame', { code }, 'rerender');
  await settle(guest);
  const own = JSON.stringify(latest(guest, 'dealt').cards);
  expect(latest(host, 'dealt').cards).toHaveLength(2);
  const cardsSent = guest.seen.filter((entry) => entry.data && /"suit"/.test(JSON.stringify(entry.data)));
  expect(cardsSent.map((entry) => entry.name)).toEqual(['dealt']);
  expect(JSON.stringify(cardsSent[0].data.cards)).toBe(own);
});

test('an illegal bet is refused and the choice is handed back', async () => {
  const { code, players: [host, guest] } = await table('Ann', 'Ben');
  await host.ask('startGame', { code }, 'rerender', (data) => data.myStatus === 'Their Turn');
  const moves = await host.ask('moveMade', { move: 'raise', bet: -1000 }, 'displayPossibleMoves');
  expect(moves).toMatchObject({ raise: 'yes', minTo: 4, maxTo: 100 });
  guest.socket.emit('moveMade', { move: 'raise', bet: 50 });
  guest.socket.emit('moveMade', null);
  await settle(guest);
  const called = await host.ask('moveMade', { move: 'call' }, 'rerender');
  expect(called.players.map((player) => player.money)).toEqual([98, 98]);
});

test('names that would confuse the results are refused', async () => {
  const client = newClient();
  for (const username of ['', '   ', 'a,b', 'x\n', 'a\u200bb', 'thirteen chars', 7, null]) {
    const answer = await client.ask('host', { username }, 'hostRoom');
    expect([username, answer.ok]).toEqual([username, username === 'x\n']);
  }
  const { code } = await table('Ann');
  const twin = await client.ask('join', { username: ' Ann ', code }, 'joinRoom');
  expect(twin).toMatchObject({ ok: false, reason: 'name-taken' });
});

test('a solo player called Demon does not share a name with the bot', async () => {
  const client = newClient();
  await client.ask('solo', { username: 'Demon' }, 'rerender');
  expect(latest(client, 'rerender').players.map((player) => player.username)).toEqual(['Demon', 'CPU']);
});

test('a table seats nine', async () => {
  const { code } = await table(...'abcdefghi');
  const tenth = await newClient().ask('join', { username: 'j', code }, 'joinRoom');
  expect(tenth).toMatchObject({ ok: false, reason: 'room-full' });
});

test('a second table gives up the seat at the first', async () => {
  const { code, players: [host, guest] } = await table('Ann', 'Ben');
  const left = guest.next('hostRoomUpdate', (data) => data.players.length === 1);
  await host.ask('solo', { username: 'Ann' }, 'soloRoom');
  expect(await left).toEqual({ host: 'Ben', players: ['Ben'], code });
});

test('someone can join between hands and is dealt into the next one', async () => {
  const { code, players: [host] } = await table('Ann', 'Ben');
  await host.ask('startGame', { code }, 'rerender');
  const late = newClient();
  expect(await late.ask('join', { username: 'Cat', code }, 'joinRoom')).toMatchObject({ reason: 'game-started' });
  await host.ask('moveMade', { move: 'fold' }, 'endHand');
  expect(await late.ask('join', { username: 'Cat', code }, 'joinRoom')).toMatchObject({ ok: true });
  const dealt = late.next('dealt');
  host.socket.emit('startNextRound');
  expect((await dealt).players).toEqual(['Ann', 'Ben', 'Cat']);
});

test('losing a connection on your turn passes the hand on', async () => {
  const { code, players: [host, second, third] } = await table('Ann', 'Ben', 'Cat');
  await host.ask('startGame', { code }, 'rerender', (data) => data.myStatus === 'Their Turn');
  const moved = second.next('rerender', (data) => data.myStatus === 'Their Turn');
  host.socket.close();
  await moved;
  const over = third.next('endHand');
  second.socket.emit('moveMade', { move: 'fold' });
  expect((await over).winner).toBe('Cat');
  expect(await second.ask('startNextRound', {}, 'dealt')).toMatchObject({ players: ['Ben', 'Cat'] });
});
