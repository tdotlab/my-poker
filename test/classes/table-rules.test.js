const Game = require('../../src/classes/game.js');
const Card = require('../../src/classes/card.js');

const cards = (text) =>
  text.split(' ').map((code) => {
    const value = code.slice(0, -1);
    const suit = { s: '♠', h: '♥', d: '♦', c: '♣' }[code.slice(-1)];
    return new Card(/^\d+$/.test(value) ? Number(value) : value, suit);
  });

// Seats players a, b, c... with the given stacks and records what they are sent.
const seat = (...stacks) => {
  const game = new Game('ROOM', 'a');
  stacks.forEach((money, index) => {
    const id = 'abcdefghi'[index];
    const socket = { id, sent: [], emit: (name, data) => socket.sent.push([name, data]) };
    game.addPlayer(id, socket).money = money;
  });
  return game;
};

const player = (game, id) => game.players.find((p) => p.getUsername() === id);
const turn = (game) => game.players.filter((p) => p.getStatus() === 'Their Turn').map((p) => p.getUsername()).join();
const act = (game, id, move, amount) => game.makeMove({ id }, move, amount);
const stacks = (game) => game.players.map((p) => p.money);
const lastSent = (game, id, name) => player(game, id).socket.sent.filter((entry) => entry[0] === name).pop()[1];

const rig = (game, hands, board) => {
  Object.entries(hands).forEach(([id, hand]) => { player(game, id).cards = cards(hand); });
  const runout = cards(board);
  game.deck.dealRandomCard = () => runout.shift();
};

test('three or more players act clockwise from the big blind, then from the small blind', () => {
  const game = seat(100, 100, 100, 100);
  game.startGame();
  expect(game.roundData.smallBlind).toBe(1);

  const preflop = [];
  for (let i = 0; i < 4; i += 1) {
    preflop.push(turn(game));
    act(game, turn(game), i === 3 ? 'check' : 'call');
  }
  expect(preflop).toEqual(['d', 'a', 'b', 'c']);

  const flop = [];
  for (let i = 0; i < 4; i += 1) {
    flop.push(turn(game));
    act(game, turn(game), 'check');
  }
  expect(flop).toEqual(['b', 'c', 'd', 'a']);
  expect(game.getStageName()).toBe('Turn');
});

test('heads-up, the dealer posts the small blind and acts first only before the flop', () => {
  const game = seat(100, 100);
  game.startGame();
  expect(player(game, 'a').getDealer()).toBe(true);
  expect(player(game, 'a').getBlind()).toBe('Small Blind');
  expect(turn(game)).toBe('a');
  act(game, 'a', 'call');
  expect(turn(game)).toBe('b');
  act(game, 'b', 'check');
  expect(turn(game)).toBe('b');
});

test('each side pot goes to the best hand that paid into it', () => {
  const game = seat(20, 50, 100);
  game.startGame();
  rig(game, { a: 'As Ah', b: 'Ks Kh', c: 'Qs Qh' }, '2d 7c 9d 3c 4h');
  act(game, 'a', 'raise', 20);
  act(game, 'b', 'raise', 50);
  // Nobody is left to raise, so c can only match.
  expect(act(game, 'c', 'raise', 100)).toBe(false);
  act(game, 'c', 'call');
  expect(game.roundInProgress).toBe(false);
  // a wins 20 from each, and b wins the other 30 from c.
  expect(stacks(game)).toEqual([60, 60, 50]);
  expect(lastSent(game, 'a', 'reveal').winners.split(',').sort()).toEqual(['a', 'b']);
});

test('a short all-in cannot win a folded player\'s chips beyond their own bet', () => {
  const game = seat(10, 100, 100);
  game.startGame();
  rig(game, { a: 'As Ah', b: 'Ks Kh', c: 'Qs Qh' }, '2d 7c 9d 3c 4h');
  act(game, 'a', 'raise', 10);
  act(game, 'b', 'raise', 40);
  act(game, 'c', 'raise', 80);
  act(game, 'b', 'fold');
  expect(game.roundInProgress).toBe(false);
  expect(stacks(game)).toEqual([30, 60, 120]);
});

test('a refunded bet does not make the loser a winner', () => {
  const game = seat(30, 100);
  game.startGame();
  rig(game, { a: 'As Ah', b: 'Ks Kh' }, '2d 7c 9d 3c 4h');
  act(game, 'a', 'raise', 30);
  act(game, 'b', 'call');
  expect(stacks(game)).toEqual([60, 70]);
  expect(lastSent(game, 'b', 'reveal').winners).toBe('a');
});

test('a split pot pays whole chips, odd one first to the dealer\'s left', () => {
  const game = seat(100, 100, 100);
  game.startGame();
  rig(game, { a: '2s 3h', b: '2h 3d', c: '4s 5h' }, 'As Ks Qd Jc 10h');
  act(game, 'a', 'raise', 7);
  act(game, 'b', 'fold');
  act(game, 'c', 'call');
  for (let i = 0; i < 6; i += 1) act(game, turn(game), 'check');
  expect(game.roundInProgress).toBe(false);
  expect(stacks(game)).toEqual([100, 99, 101]);
});

test('a big blind too short to post in full does not freeze the table', () => {
  const game = seat(100, 100, 1);
  game.startGame();
  expect(player(game, 'c').allIn).toBe(true);
  expect(game.getPossibleMoves({ id: 'a' }).call).toBe(2);
  act(game, 'a', 'call');
  act(game, 'b', 'call');
  expect(game.getStageName()).toBe('Flop');
  for (let i = 0; i < 6; i += 1) act(game, turn(game), 'check');
  expect(game.roundInProgress).toBe(false);
  expect(stacks(game).reduce((a, b) => a + b)).toBe(201);
});

test('folded cards are not sent to anyone at showdown', () => {
  const game = seat(100, 100, 100);
  game.startGame();
  act(game, 'a', 'fold');
  act(game, 'b', 'call');
  act(game, 'c', 'check');
  for (let i = 0; i < 6; i += 1) act(game, turn(game), 'check');
  const shown = lastSent(game, 'b', 'reveal').cards;
  expect(shown.find((entry) => entry.username === 'a').cards).toBeNull();
  expect(shown.find((entry) => entry.username === 'c').cards).toHaveLength(2);
});

test('moves that are not on offer are refused and change nothing', () => {
  const game = seat(100, 100);
  game.startGame();
  const before = JSON.stringify([stacks(game), game.roundData.bets, turn(game)]);
  const attempts = [
    ['b', 'raise', 10], ['a', 'check'], ['a', 'bet', 10], ['a', 'raise', 3], ['a', 'raise', 101],
    ['a', 'raise', -50], ['a', 'raise', 10.5], ['a', 'raise', '10'], ['a', 'raise', NaN],
    ['a', 'raise', Infinity], ['a', 'raise'], ['a', 'raise', [10]], ['a', 'win'], ['a', undefined], ['x', 'fold'],
  ];
  for (const [id, move, amount] of attempts) {
    expect(act(game, id, move, amount)).toBe(false);
  }
  expect(JSON.stringify([stacks(game), game.roundData.bets, turn(game)])).toBe(before);
  expect(act(game, 'a', 'raise', 4)).toBe(true);
});

test('a raise must be at least as large as the last one', () => {
  const game = seat(200, 200);
  game.startGame();
  act(game, 'a', 'raise', 12);
  expect(game.getPossibleMoves({ id: 'b' })).toMatchObject({ minTo: 22, maxTo: 200 });
  expect(act(game, 'b', 'raise', 21)).toBe(false);
  expect(act(game, 'b', 'raise', 22)).toBe(true);
});

test('a short all-in raise does not let earlier callers raise again', () => {
  const game = seat(100, 100, 13);
  game.startGame();
  act(game, 'a', 'raise', 10);
  act(game, 'b', 'call');
  act(game, 'c', 'raise', 13);
  expect(game.getPossibleMoves({ id: 'a' })).toMatchObject({ call: 13, raise: 'no' });
});

test('a player who leaves mid-hand folds, and their chips stay in the pot', () => {
  const game = seat(100, 100, 100);
  game.startGame();
  act(game, 'a', 'raise', 20);
  act(game, 'b', 'call');
  act(game, 'c', 'call');
  game.disconnectPlayer(player(game, 'b'));
  expect(game.roundInProgress).toBe(true);
  expect(turn(game)).toBe('c');
  for (let i = 0; i < 6; i += 1) act(game, turn(game), 'check');
  expect(game.roundInProgress).toBe(false);
  expect(game.getPlayersArray()).toEqual(['a', 'c']);
  expect(stacks(game).reduce((a, b) => a + b)).toBe(220);
});

test('leaving a heads-up hand gives the pot to the player who stayed', () => {
  const game = seat(100, 100);
  game.startGame();
  act(game, 'a', 'raise', 20);
  game.disconnectPlayer(player(game, 'a'));
  expect(game.roundInProgress).toBe(false);
  expect(game.getPlayersArray()).toEqual(['b']);
  expect(stacks(game)).toEqual([120]);
  expect(game.getHostName()).toBe('b');
});
