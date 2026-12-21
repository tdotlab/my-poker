// server-side socket.io backend event handling
const express = require('express');
const http = require('http');
const path = require('path');
const socketio = require('socket.io');
const Game = require('./classes/game.js');
const deepseek = require('./classes/deepseek.js');
const { publicAccountConfig } = require('./classes/account-config.js');
const {
  createUniqueRoomCode,
  availableGuestName,
  JoinRateLimiter,
} = require('./classes/room-access.js');

const app = express();
const server = http.createServer(app);
const io = socketio(server);

const PORT = process.env.PORT || 3000;

const supabaseBrowserBundle = path.join(
  path.dirname(require.resolve('@supabase/supabase-js/package.json')),
  'dist',
  'umd',
  'supabase.js'
);

app.get('/api/config', (_req, res) => {
  res.json(publicAccountConfig());
});
app.get('/vendor/supabase.js', (_req, res) => {
  res.sendFile(supabaseBrowserBundle);
});
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    demon: {
      configured: deepseek.isConfigured(),
      ...deepseek.getStats(),
    },
  });
});
app.use('/', express.static(__dirname + '/client'));

let rooms = [];

// One 52-card deck is shared by the whole table.
const MAX_PLAYERS = 9;

// Winners are sent as a comma-separated list, so a name cannot hold a comma.
const cleanUsername = (username) => {
  const name = typeof username === 'string' ? username.trim() : '';
  return name.length > 0 && name.length <= 12 && !/[,\p{C}]/u.test(name) ? name : null;
};

const findSeatedGame = (socket) =>
  rooms.find((room) => room.players.some((player) => player.socket.id === socket.id));

// A connection holds one seat. Taking another gives up the first.
const leaveTable = (socket) => {
  const game = findSeatedGame(socket);
  if (!game) return;
  game.disconnectPlayer(game.findPlayer(socket.id));
  if (game.players.every((player) => player.isBot || player.left)) {
    rooms = rooms.filter((room) => room !== game);
  }
};

const newRoomCode = () => createUniqueRoomCode((code) => rooms.some((room) => room.getCode() === code));
const joinRateLimiter = new JoinRateLimiter();

io.on('connection', (socket) => {
  console.log('new connection ', socket.id);
  socket.on('host', (data) => {
    const username = cleanUsername(data && data.username);
    if (!username) {
      socket.emit('hostRoom', { ok: false, reason: 'invalid-name' });
      return;
    }
    leaveTable(socket);
    const code = newRoomCode();
    const game = new Game(code, username);
    rooms.push(game);
    game.addPlayer(username, socket);
    game.emitPlayers('hostRoom', {
      ok: true,
      code: code,
      host: username,
      players: game.getPlayersArray(),
      username: username,
    });
  });

  socket.on('join', (data) => {
    const reject = (reason, details) => socket.emit('joinRoom', { ok: false, reason, ...details });
    const rate = joinRateLimiter.allow(socket.id);
    if (!rate.allowed) return reject('rate-limited', { retryAfterMs: rate.retryAfterMs });

    const username = cleanUsername(data && data.username);
    if (!username) return reject('invalid-name');
    const game = rooms.find((r) => r.getCode() === data.code);
    if (!game) return reject('room-not-found');
    if (game === findSeatedGame(socket)) return reject('already-seated');
    if (game.roundInProgress) return reject('game-started');
    if (game.getNumPlayers() >= MAX_PLAYERS) return reject('room-full');
    const existingNames = game.getPlayersArray();
    const playerName = availableGuestName(username, existingNames) || username;
    if (existingNames.includes(playerName)) return reject('name-taken');

    leaveTable(socket);
    game.addPlayer(playerName, socket);
    const lobby = {
      host: game.getHostName(),
      players: game.getPlayersArray(),
      code: game.getCode(),
    };
    socket.emit('joinRoom', { ok: true, ...lobby, username: playerName });
    game.emitPlayers('joinRoomUpdate', lobby);
    game.emitPlayers('hostRoomUpdate', lobby);
  });

  socket.on('solo', (data) => {
    const username = cleanUsername(data && data.username);
    if (!username) {
      socket.emit('soloRoom', undefined);
      return;
    }

    leaveTable(socket);
    const game = new Game(newRoomCode(), username);
    game.addPlayer(username, socket);
    // Solo play is intentionally self-contained. The rule-based Demon is
    // immediate and works whether or not an AI provider is configured.
    // Seats are told apart by name, so the bot steps aside for a human Demon.
    game.addBot(username === 'Demon' ? 'CPU' : 'Demon', {
      allowRemoteAI: false,
    });
    rooms.push(game);

    socket.emit('soloRoom', { code: game.getCode() });
    game.emitPlayers('gameBegin', { code: game.getCode(), solo: true });
    game.startGame();
  });

  socket.on('startGame', (data) => {
    const game = data && rooms.find((r) => r.getCode() === data.code);
    if (!game) {
      socket.emit('gameBegin', undefined);
      return;
    }
    const player = game.findPlayer(socket.id);
    if (
      player.socket.id !== socket.id ||
      player.getUsername() !== game.getHostName() ||
      game.roundInProgress ||
      game.getNumPlayers() < 2
    ) {
      return;
    }
    game.emitPlayers('gameBegin', { code: game.getCode() });
    game.startGame();
  });

  socket.on('addDemon', (data) => {
    const game = data && rooms.find((r) => r.getCode() === data.code);
    const player = game && game.players.find((candidate) => candidate.socket && candidate.socket.id === socket.id);
    if (
      !game ||
      !player ||
      player.getUsername() !== game.getHostName() ||
      game.roundInProgress ||
      game.getNumPlayers() >= MAX_PLAYERS ||
      game.players.some((candidate) => candidate.isBot) ||
      game.getPlayersArray().includes('Demon')
    ) {
      socket.emit('demonAdded', { ok: false });
      return;
    }

    game.addBot('Demon');
    game.emitPlayers('demonAdded', { ok: true });
    const lobby = {
      host: game.getHostName(),
      players: game.getPlayersArray(),
      code: game.getCode(),
    };
    game.emitPlayers('joinRoomUpdate', lobby);
    game.emitPlayers('hostRoomUpdate', lobby);
  });

  socket.on('evaluatePossibleMoves', () => {
    const game = findSeatedGame(socket);
    if (game && game.roundInProgress) {
      socket.emit('displayPossibleMoves', game.getPossibleMoves(socket));
    }
  });

  socket.on('startNextRound', () => {
    const game = findSeatedGame(socket);
    if (game && game.roundNum > 0 && !game.roundInProgress && game.getNumPlayers() >= 2) {
      game.startNewRound();
    }
  });

  socket.on('moveMade', (data) => {
    const game = findSeatedGame(socket);
    if (!data || !game || game.makeMove(socket, data.move, data.bet)) return;
    // The client locks its buttons once it has sent a move, so a refused one has
    // to hand the choice back.
    if (game.roundInProgress && game.findPlayer(socket.id).getStatus() === 'Their Turn') {
      socket.emit('displayPossibleMoves', game.getPossibleMoves(socket));
    }
  });

  socket.on('disconnect', () => {
    joinRateLimiter.forget(socket.id);
    leaveTable(socket);
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`hosting on port ${PORT}`));
}

module.exports = { server, io };
