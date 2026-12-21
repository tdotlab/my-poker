// server-side game logic for a texas hold 'em game
const Deck = require('./deck.js');
const Player = require('./player.js');
const createBotSocket = require('./bot.js');
const Hand = require('pokersolver').Hand;

const Game = function (name, host) {
  this.deck = new Deck();
  this.host = host;
  this.players = [];
  this.status = 0;
  this.cardsPerPlayer = 2;
  this.currentlyPlayed = 0;
  this.gameWinner = null;
  this.gameName = name;
  this.roundNum = 0;
  this.roundData = {
    dealer: 0,
    bigBlind: '',
    smallBlind: '',
    turn: '',
    bets: [],
  };
  this.actionHistory = [];
  this.community = [];
  this.foldPot = 0;
  this.roundInProgress = false;
  this.autoBuyIns = true;
  this.debug = false;
  this.smallBlind = 1;
  this.bigBlind = 2;
  // Smallest legal increase over the current bet, reset every street.
  this.minRaise = this.bigBlind;

  const constructor = (function () {})(this);

  this.log = () => {
    if (this.debug) {
      console.log(...arguments);
    }
  };

  this.nextIndex = (index) => (index + 1) % this.players.length;

  // Still in the hand with chips left to bet.
  this.canAct = (player) => player.getStatus() != 'Fold' && !player.allIn;

  this.assignBlind = () => {
    // Heads-up, the dealer posts the small blind.
    this.roundData.smallBlind =
      this.players.length === 2
        ? this.roundData.dealer
        : this.nextIndex(this.roundData.dealer);
    this.roundData.bigBlind = this.nextIndex(this.roundData.smallBlind);

    this.log('smallBlind: ' + this.roundData.smallBlind);
    this.log('bigBlind: ' + this.roundData.bigBlind);

    for (let i = 0; i < this.players.length; i++) {
      this.players[i].setDealer(i === this.roundData.dealer);
      if (i === this.roundData.bigBlind) {
        this.players[i].setBlind('Big Blind');
      } else if (i === this.roundData.smallBlind) {
        this.players[i].setBlind('Small Blind');
      } else {
        this.players[i].setBlind('');
      }
      this.players[i].setStatus('');
    }
  };

  this.setTurn = (index) => {
    for (const player of this.players) {
      if (player.getStatus() == 'Their Turn') player.setStatus('');
    }
    this.roundData.turn = this.players[index].getUsername();
    this.players[index].setStatus('Their Turn');
  };

  this.startNewRound = () => {
    this.roundInProgress = true;
    this.foldPot = 0;
    this.minRaise = this.bigBlind;
    this.community = [];
    this.roundData.turn = '';
    this.roundData.bets = [];
    this.actionHistory = [];
    this.dealCards();
    this.log('deck len' + this.deck.cards.length);
    for (const player of this.players) {
      player.allIn = false;
      player.actedAt = null;
      player.foldedBet = 0;
    }

    // Init dealer
    if (this.roundNum == 0) {
      this.roundData.dealer = 0;
    } else {
      this.roundData.dealer =
        this.roundData.dealer + 1 < this.players.length
          ? this.roundData.dealer + 1
          : 0;
    }
    // Init blind and first player
    this.assignBlind();

    if (this.autoBuyIns) {
      for (const player of this.players) {
        if (player.getMoney() == 0) {
          player.money = 100;
          player.buyIns = player.buyIns + 1;
        }
      }
    }

    // handle big and small blind initial forced bets

    const bigBlindPlayer = this.players[this.roundData.bigBlind];
    const bigBlindAmount = Math.min(bigBlindPlayer.money, this.bigBlind);
    bigBlindPlayer.money -= bigBlindAmount;
    bigBlindPlayer.allIn = bigBlindPlayer.money === 0;
    this.roundData.bets.push([
      {
        player: bigBlindPlayer.getUsername(),
        bet: bigBlindAmount,
      },
    ]);

    const smallBlindPlayer = this.players[this.roundData.smallBlind];
    const smallBlindAmount = Math.min(smallBlindPlayer.money, this.smallBlind);
    smallBlindPlayer.money -= smallBlindAmount;
    smallBlindPlayer.allIn = smallBlindPlayer.money === 0;
    this.roundData.bets[0].push({
      player: smallBlindPlayer.getUsername(),
      bet: smallBlindAmount,
    });

    this.actionHistory.push(
      {
        street: 'Pre-Flop',
        player: bigBlindPlayer.getUsername(),
        action: 'post_big_blind',
        amount: bigBlindAmount,
      },
      {
        street: 'Pre-Flop',
        player: smallBlindPlayer.getUsername(),
        action: 'post_small_blind',
        amount: smallBlindAmount,
      }
    );

    this.roundNum++;
    // Posting the blinds can put short stacks all-in and leave nobody to act.
    if (this.isStageComplete()) {
      this.moveOntoNextPlayer(bigBlindPlayer);
    } else {
      this.passTurn(bigBlindPlayer);
      this.rerender();
    }
  };

  this.rerender = () => {
    let playersData = [];
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      playersData.push({
        username: this.players[pn].getUsername(),
        status: this.players[pn].getStatus(),
        blind: this.players[pn].getBlind(),
        money: this.players[pn].getMoney(),
        buyIns: this.players[pn].buyIns,
        isChecked: this.playerIsChecked(this.players[pn]),
      });
    }
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      this.players[pn].emit('rerender', {
        community: this.community,
        topBet: this.getCurrentTopBet(),
        bets: this.roundData.bets,
        username: this.players[pn].getUsername(),
        round: this.roundNum,
        stage: this.getStageName(),
        pot: this.getCurrentPot(),
        players: playersData,
        myMoney: this.players[pn].getMoney(),
        myBet: this.getPlayerBetInStage(this.players[pn]),
        myStatus: this.players[pn].getStatus(),
        myBlind: this.players[pn].getBlind(),
        roundInProgress: this.roundInProgress,
        buyIns: this.players[pn].buyIns,
      });
    }
  };

  this.getCurrentPot = () => {
    if (this.roundData.bets == undefined || this.roundData.bets.length == 0)
      return 0;
    else {
      let sum = 0;
      for (let i = 0; i < this.roundData.bets.length; i++) {
        sum += this.roundData.bets[i].reduce(
          (acc, curr) =>
            curr.bet != 'Buy-in' && curr.bet != 'Fold'
              ? acc + curr.bet
              : acc + 0,
          0
        );
      }
      return this.foldPot + sum;
    }
  };

  this.getPlayerBetInStage = (player) => {
    if (
      this.roundData.bets == undefined ||
      this.roundData.bets.length == 0 ||
      this.getCurrentRoundBets() == undefined
    )
      return 0;
    const stageData = this.getCurrentRoundBets();
    let totalBetInStage = 0;

    for (let j = 0; j < stageData.length; j++) {
      if (
        stageData[j].player == player.getUsername() &&
        stageData[j].bet != 'Buy-in' &&
        stageData[j].bet != 'Fold'
      ) {
        totalBetInStage += stageData[j].bet;
        break;
      }
    }
    return totalBetInStage;
  };

  this.getCurrentTopBet = () => {
    if (this.roundData.bets == undefined || this.roundData.bets.length == 0)
      return 0;
    else {
      let maxBet = 0;
      for (let i = 0; i < this.players.length; i++) {
        maxBet = Math.max(maxBet, this.getPlayerBetInStage(this.players[i]));
      }
      // A big blind who is short of chips does not lower the price for the rest.
      if (
        this.roundData.bets.length == 1 &&
        this.players.filter(this.canAct).length > 1
      ) {
        maxBet = Math.max(maxBet, this.bigBlind);
      }
      return maxBet;
    }
  };

  this.getStageName = () => {
    if (this.roundData.bets.length == 1) {
      return 'Pre-Flop';
    } else if (this.roundData.bets.length == 2) {
      return 'Flop';
    } else if (this.roundData.bets.length == 3) {
      return 'Turn';
    } else if (this.roundData.bets.length == 4) {
      return 'River';
    } else {
      return 'Error';
    }
  };

  this.recordAction = (player, action, amount) => {
    this.actionHistory.push({
      street: this.getStageName(),
      player: player.getUsername(),
      action,
      amount: Number.isFinite(Number(amount)) ? Number(amount) : null,
    });
  };

  this.playerIsChecked = (playr) => {
    if (this.roundData.bets) {
      const bets = this.getCurrentRoundBets() || [];
      return bets.some((a) => a.player == playr.getUsername() && a.bet == 0);
    }
  };

  // After the flop, the first active player left of the dealer opens.
  this.findFirstToGoPlayer = () => {
    let index = this.roundData.dealer;
    for (let i = 0; i < this.players.length; i++) {
      index = this.nextIndex(index);
      if (this.canAct(this.players[index])) break;
    }
    return index;
  };

  this.getNonFoldedPlayer = () => {
    let numNonFolds = 0;
    let nonFolderPlayer;
    for (let i = 0; i < this.getNumPlayers(); i++) {
      if (this.players[i].getStatus() != 'Fold') {
        numNonFolds++;
        nonFolderPlayer = this.players[i];
      }
    }
    return [numNonFolds, nonFolderPlayer];
  };

  this.updateStage = () => {
    this.minRaise = this.bigBlind;
    for (const player of this.players) {
      player.actedAt = null;
    }
    this.roundData.bets.push([]);
    this.setTurn(this.findFirstToGoPlayer());
  };

  // Hand the turn to the next player who still owes a decision.
  this.passTurn = (from) => {
    const topBet = this.getCurrentTopBet();
    let index = this.players.indexOf(from);
    for (let i = 0; i < this.players.length; i++) {
      index = this.nextIndex(index);
      const player = this.players[index];
      if (
        this.canAct(player) &&
        (player.actedAt === null || this.getPlayerBetInStage(player) < topBet)
      ) {
        this.setTurn(index);
        return;
      }
    }
  };

  this.moveOntoNextPlayer = (from) => {
    // check if everyone folded but one
    const [numNonFolds, nonFolderPlayer] = this.getNonFoldedPlayer();
    if (numNonFolds == 1) {
      this.log('everyone folded except one');
      nonFolderPlayer.money = this.getCurrentPot() + nonFolderPlayer.money;
      this.endHandAllFold(nonFolderPlayer.getUsername());
      return;
    }

    if (!this.isStageComplete()) {
      this.log('stage not complete');
      this.passTurn(from);
      this.rerender();
      return;
    }

    this.log('stage complete');
    // stage-by-stage logic.
    if (this.allPlayersAllIn()) {
      this.log(' all players all in');
      if (this.roundData.bets.length == 1) {
        this.community.push(this.deck.dealRandomCard());
        this.community.push(this.deck.dealRandomCard());
        this.community.push(this.deck.dealRandomCard());
        this.roundData.bets.push([]);
      }
      if (this.roundData.bets.length == 2) {
        this.community.push(this.deck.dealRandomCard());
        this.roundData.bets.push([]);
      }
      if (this.roundData.bets.length == 3) {
        this.community.push(this.deck.dealRandomCard());
        this.roundData.bets.push([]);
      }
      this.rerender();
    }
    if (this.roundData.bets.length == 4) {
      const roundResults = this.evaluateWinners();
      const winningData = this.distributeMoney(roundResults);
      for (const playerResult of roundResults.playersData) {
        playerResult.player.setStatus(playerResult.hand.name);
      }
      this.revealCards(winningData.filter((a) => a.winner));
      return;
    }
    this.community.push(this.deck.dealRandomCard());
    if (this.roundData.bets.length == 1) {
      this.community.push(this.deck.dealRandomCard());
      this.community.push(this.deck.dealRandomCard());
    }
    this.updateStage();
    this.rerender();
  };

  this.getPlayerBetInStageNum = (player, stageNum) => {
    if (
      this.roundData.bets == undefined ||
      this.roundData.bets.length == 0 ||
      this.roundData.bets[stageNum - 1] == undefined
    )
      return 0;
    const stageData = this.roundData.bets[stageNum - 1];
    let totalBetInStage = 0;

    for (let j = 0; j < stageData.length; j++) {
      if (
        stageData[j].player == player.getUsername() &&
        stageData[j].bet != 'Buy-in' &&
        stageData[j].bet != 'Fold'
      )
        totalBetInStage += stageData[j].bet;
    }
    return totalBetInStage;
  };

  this.getTotalBetsInStageNum = (stageNum) => {
    if (
      this.roundData.bets == undefined ||
      this.roundData.bets.length == 0 ||
      this.roundData.bets[stageNum - 1] == undefined
    )
      return 0;
    const stageData = this.roundData.bets[stageNum - 1];
    let totalBetInStage = 0;

    for (let j = 0; j < stageData.length; j++) {
      if (stageData[j].bet != 'Buy-in' && stageData[j].bet != 'Fold')
        totalBetInStage += stageData[j].bet;
    }
    return totalBetInStage;
  };

  this.getTotalInvested = (player) => {
    return (
      this.getPlayerBetInStageNum(player, 1) +
      this.getPlayerBetInStageNum(player, 2) +
      this.getPlayerBetInStageNum(player, 3) +
      this.getPlayerBetInStageNum(player, 4)
    );
  };

  // Splits the pot at each live player's total bet, so nobody can win more from an
  // opponent than they put in themselves. Players come in seat order from the
  // dealer's left, which is also the order that odd chips are handed out in.
  this.calculateMoney = (players) => {
    const levels = [
      ...new Set(players.filter((p) => p.live).map((p) => p.invested)),
    ].sort((a, b) => a - b);
    let previousLevel = 0;

    levels.forEach((level, index) => {
      // Whatever a departed player bet above everyone else joins the last pot.
      const cap = index === levels.length - 1 ? Infinity : level;
      const contributors = players.filter((p) => p.invested > previousLevel);
      const pot = contributors.reduce(
        (sum, p) => sum + Math.min(p.invested, cap) - previousLevel,
        0
      );
      previousLevel = level;

      if (contributors.length === 1) {
        // Nobody matched this part of the bet, so it goes back.
        contributors[0].result += pot;
        return;
      }

      const eligible = players.filter((p) => p.live && p.invested >= level);
      const best = Math.max(...eligible.map((p) => p.handStrength));
      const winners = eligible.filter((p) => p.handStrength === best);
      const share = Math.floor(pot / winners.length);
      const oddChips = pot - share * winners.length;
      winners.forEach((p, order) => {
        p.result += share + (order < oddChips ? 1 : 0);
        p.winner = true;
      });
    });
  };

  this.distributeMoney = (result) => {
    const first = this.nextIndex(this.roundData.dealer);
    const seats = this.players.slice(first).concat(this.players.slice(0, first));
    const playerInvestments = seats.map((p) => {
      const handData = result.playersData.find((w) => w.player === p);
      return {
        player: p,
        // A folded street bet has left roundData.bets, but still sits in the pot.
        invested: this.getTotalInvested(p) + p.foldedBet,
        handStrength: handData ? handData.strength : -1,
        result: 0,
        live: p.getStatus() !== 'Fold',
        winner: false,
        gain: 0,
      };
    });
    this.calculateMoney(playerInvestments);

    for (const p of playerInvestments) {
      p.gain = p.result;
      p.player.money += p.gain;
    }
    return playerInvestments;
  };

  this.evaluateWinners = () => {
    const playersData = this.players
      .filter((player) => player.getStatus() != 'Fold')
      .map((player) => ({
        player,
        hand: Hand.solve(
          this.convertCardsFormat(player.cards.concat(this.community))
        ),
        strength: 0,
      }));

    // Rank every live hand, not only the best one: a side pot can belong to a
    // player who lost the main pot. Tied hands share a strength.
    let remaining = playersData;
    for (let strength = playersData.length; remaining.length > 0; strength--) {
      const best = Hand.winners(remaining.map((data) => data.hand));
      for (const data of remaining) {
        if (best.includes(data.hand)) data.strength = strength;
      }
      remaining = remaining.filter((data) => !best.includes(data.hand));
    }

    return {
      winnerData: playersData
        .filter((data) => data.strength === playersData.length)
        .map((data) => ({
          player: data.player,
          rank: data.hand.rank,
          handTitle: data.hand.name,
        })),
      playersData,
    };
  };

  this.convertCardsFormat = (arr) => {
    let res = [];
    for (let i = 0; i < arr.length; i++) {
      let str = '';
      let value = arr[i].getValue();
      let suit = arr[i].getSuit();
      if (value == 10) {
        str += 'T';
      } else {
        str += value.toString();
      }
      if (suit == '♠') str += 's';
      else if (suit == '♥') str += 'h';
      else if (suit == '♦') str += 'd';
      else if (suit == '♣') str += 'c';
      res.push(str);
    }
    return res;
  };

  this.endHandAllFold = (username) => {
    this.log('endhandallfold' + this.players);
    this.roundInProgress = false;
    let cardData = [];
    for (let i = 0; i < this.players.length; i++) {
      cardData.push({
        username: this.players[i].getUsername(),
        money: this.players[i].getMoney(),
        text: this.players[i].getStatus(),
      });
    }
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      this.players[pn].emit('endHand', {
        winner: username,
        folded: this.players[pn].getUsername() != username ? 'Fold' : '',
        username: this.players[pn].getUsername(),
        pot: this.getCurrentPot(),
        money: this.players[pn].getMoney(),
        cards: cardData,
        bets: this.roundData.bets,
      });
    }
    this.removeDeparted();
  };

  this.revealCards = (winners) => {
    this.log('revealllllll');
    this.roundInProgress = false;
    let cardData = [];
    for (let i = 0; i < this.players.length; i++) {
      const winData = winners.find((w) => w.player === this.players[i]);
      const folded = this.players[i].getStatus() == 'Fold';
      cardData.push({
        username: this.players[i].getUsername(),
        // A folded hand stays secret.
        cards: folded ? null : this.players[i].cards,
        hand: this.players[i].getStatus(),
        folded,
        money: this.players[i].getMoney(),
        buyIns: this.players[i].buyIns,
        gain: winData ? winData.gain : null,
      });
    }
    const winnersUsernames = winners
      .map((a) => a.player.getUsername())
      .toString();
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      this.players[pn].emit('reveal', {
        username: this.players[pn].getUsername(),
        money: this.players[pn].getMoney(),
        cards: cardData,
        bets: this.roundData.bets,
        winners: winnersUsernames,
        hand: this.players[pn].getStatus(),
      });
    }
    this.removeDeparted();
  };

  this.allPlayersAllIn = () => {
    let participatingPlayers = 0;
    for (const player of this.players) {
      if (!player.allIn && player.getStatus() != 'Fold') participatingPlayers++;
    }
    return participatingPlayers <= 1;
  };

  this.isStageComplete = () => {
    const topBet = this.getCurrentTopBet();
    const active = this.players.filter(this.canAct);
    if (active.some((player) => this.getPlayerBetInStage(player) < topBet)) {
      return false;
    }
    // With one player left to bet and nothing to call, there is no decision.
    return (
      active.length <= 1 || active.every((player) => player.actedAt !== null)
    );
  };

  this.setCardsPerPlayer = (numCards) => {
    this.cardsPerPlayer = numCards;
  };

  this.getHostName = () => {
    return this.host;
  };

  this.getPlayersArray = () => {
    return this.players.map((p) => {
      return p.getUsername();
    });
  };

  this.getCode = () => {
    return this.gameName;
  };

  this.addPlayer = (playerName, socket) => {
    const player = new Player(playerName, socket, this.debug);
    this.players.push(player);
    return player;
  };

  this.addBot = (playerName, options = {}) => {
    const player = new Player(playerName, null, this.debug);
    player.isBot = true;
    player.socket = createBotSocket(this, player, options);
    this.players.push(player);
    return player;
  };

  this.getNumPlayers = () => {
    return this.players.length;
  };

  this.startGame = () => {
    if (this.roundInProgress || this.players.length < 2) return false;

    this.emitPlayers('startGame', {
      players: this.players.map((p) => {
        return p.username;
      }),
    });
    this.startNewRound();
    return true;
  };

  this.dealCards = () => {
    this.deck.shuffle();
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      this.players[pn].cards = [];
      for (let i = 0; i < this.cardsPerPlayer; i++) {
        this.players[pn].addCard(this.deck.dealRandomCard());
      }
    }

    this.refreshCards();
  };

  this.refreshCards = function () {
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      this.players[pn].cards.sort((a, b) => {
        return a.compare(b);
      });

      this.players[pn].emit('dealt', {
        currBet: this.getCurrentTopBet(),
        username: this.players[pn].getUsername(),
        cards: this.players[pn].cards,
        players: this.players.map((p) => {
          return p.username;
        }),
      });
    }
  };

  this.emitPlayers = (eventName, payload) => {
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      this.players[pn].emit(eventName, payload);
    }
  };

  this.findPlayer = (socketId) => {
    for (let pn = 0; pn < this.getNumPlayers(); pn++) {
      if (this.players[pn].socket.id === socketId) {
        return this.players[pn];
      }
    }
    return { socket: { id: 0 } };
  };

  this.removePlayer = (player) => {
    const index = this.players.indexOf(player);
    if (index === -1) return;
    this.players.splice(index, 1);
    // Keep the button where it was among the players who remain.
    if (index <= this.roundData.dealer) this.roundData.dealer--;
  };

  this.removeDeparted = () => {
    for (const player of this.players.filter((p) => p.left)) {
      this.removePlayer(player);
    }
  };

  this.disconnectPlayer = (player) => {
    if (this.roundInProgress) {
      // The seat stays until the hand is over, because its chips are in the pot.
      // An all-in player has no decisions left and keeps their claim on it.
      player.left = true;
      player.socket = { id: null, emit: () => {} };
      if (this.canAct(player)) {
        const wasTheirTurn = player.getStatus() == 'Their Turn';
        this.foldPlayer(player);
        if (
          wasTheirTurn ||
          this.getNonFoldedPlayer()[0] == 1 ||
          this.isStageComplete()
        ) {
          this.moveOntoNextPlayer(player);
        }
      }
    } else {
      this.removePlayer(player);
    }
    if (player.getUsername() == this.host) {
      const heir = this.players.find((p) => !p.isBot && !p.left);
      if (heir) this.host = heir.getUsername();
    }
    this.emitPlayers('playerDisconnected', { player: player.getUsername() });
    const lobby = {
      host: this.host,
      players: this.players
        .filter((p) => !p.left)
        .map((p) => p.getUsername()),
      code: this.getCode(),
    };
    this.emitPlayers('joinRoomUpdate', lobby);
    this.emitPlayers('hostRoomUpdate', lobby);
    this.rerender();
  };

  this.getCurrentRoundBets = () => {
    return this.roundData.bets[this.roundData.bets.length - 1];
  };

  this.setPlayerBetInStage = (player, bet) => {
    const bets = this.getCurrentRoundBets();
    const entry = bets.find((a) => a.player == player.getUsername());
    if (entry) entry.bet = bet;
    else bets.push({ player: player.getUsername(), bet });
  };

  // Brings a player's bet on this street up to a total, out of their stack.
  this.commit = (player, total) => {
    player.money -= total - this.getPlayerBetInStage(player);
    if (player.money == 0) player.allIn = true;
    this.setPlayerBetInStage(player, total);
  };

  this.finishAction = (player, action, amount) => {
    player.actedAt = this.getCurrentTopBet();
    this.recordAction(player, action, amount);
    this.moveOntoNextPlayer(player);
    return true;
  };

  this.foldPlayer = (player) => {
    player.foldedBet = this.getPlayerBetInStage(player);
    this.foldPot += player.foldedBet;
    player.setStatus('Fold');
    this.setPlayerBetInStage(player, 'Fold');
    this.recordAction(player, 'fold', null);
  };

  this.fold = (socket) => {
    const player = this.findPlayer(socket.id);
    this.foldPlayer(player);
    this.moveOntoNextPlayer(player);
    return true;
  };

  this.call = (socket) => {
    const player = this.findPlayer(socket.id);
    const reachable = player.getMoney() + this.getPlayerBetInStage(player);
    this.commit(player, Math.min(reachable, this.getCurrentTopBet()));
    return this.finishAction(player, 'call', this.getPlayerBetInStage(player));
  };

  this.check = (socket) => {
    const player = this.findPlayer(socket.id);
    this.setPlayerBetInStage(player, this.getPlayerBetInStage(player));
    return this.finishAction(player, 'check', 0);
  };

  // Bets and raises both name the player's total for the street.
  this.wager = (player, action, total) => {
    const topBet = this.getCurrentTopBet();
    const currBet = this.getPlayerBetInStage(player);
    if (
      !(total > currBet) ||
      total < topBet ||
      total - currBet > player.getMoney()
    ) {
      return false;
    }
    this.minRaise = Math.max(this.minRaise, total - topBet);
    this.commit(player, total);
    return this.finishAction(player, action, total);
  };

  this.bet = (socket, bet) => this.wager(this.findPlayer(socket.id), 'bet', bet);

  this.raise = (socket, bet) =>
    this.wager(this.findPlayer(socket.id), 'raise', bet);

  // The way in for anything a client asks for. The moves above trust their
  // caller, so whether this player may make this move now is decided here.
  this.makeMove = (socket, move, amount) => {
    const player = this.players.find((p) => p.socket.id === socket.id);
    if (
      !player ||
      !this.roundInProgress ||
      player.getStatus() !== 'Their Turn'
    ) {
      return false;
    }
    const moves = this.getPossibleMoves(socket);
    if (move === 'fold') return this.fold(socket);
    if (move === 'check' && moves.check === 'yes') return this.check(socket);
    if (move === 'call' && moves.call !== 'no') return this.call(socket);
    if (
      (move === 'bet' || move === 'raise') &&
      moves[move] === 'yes' &&
      Number.isSafeInteger(amount) &&
      amount >= moves.minTo &&
      amount <= moves.maxTo
    ) {
      return this[move](socket, amount);
    }
    return false;
  };

  this.getPossibleMoves = (socket) => {
    const player = this.findPlayer(socket.id);
    const playerBet = this.getPlayerBetInStage(player);
    const topBet = this.getCurrentTopBet();
    const maxTo = player.getMoney() + playerBet;
    if (player.getStatus() == 'Fold') {
      this.log('Error: Folded players should not be able to move.');
    }

    // An all-in for less than a full raise does not let someone who has already
    // acted raise again. A check leaves the right to raise open.
    const mayReopen =
      player.actedAt === null ||
      player.actedAt === 0 ||
      topBet - player.actedAt >= this.minRaise;
    const mayWager =
      mayReopen &&
      maxTo > topBet &&
      this.players.some((p) => p !== player && this.canAct(p));
    const fullWager =
      topBet < this.bigBlind ? this.bigBlind : topBet + this.minRaise;

    let call = 'no';
    if (topBet > playerBet) call = topBet >= maxTo ? 'all-in' : topBet;
    return {
      fold: 'yes',
      check: topBet <= playerBet ? 'yes' : 'no',
      call,
      bet: mayWager && topBet === 0 ? 'yes' : 'no',
      raise: mayWager && topBet > 0 ? 'yes' : 'no',
      minTo: Math.min(maxTo, fullWager),
      maxTo,
    };
  };
};

module.exports = Game;
