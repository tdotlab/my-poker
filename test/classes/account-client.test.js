const account = require('../../src/client/account.js');

test('normalises only complete public account configuration', () => {
  expect(account.normalizeConfig({ enabled: true, url: 'https://db.test', anonKey: 'anon' })).toEqual({
    enabled: true,
    url: 'https://db.test',
    anonKey: 'anon',
  });
  expect(account.normalizeConfig({ enabled: true, url: 'https://db.test' })).toEqual({
    enabled: false,
    url: null,
    anonKey: null,
  });
});

test('classifies wins, losses, and split pots', () => {
  expect(account.classifyResult('Guest', 'Guest')).toBe('win');
  expect(account.classifyResult('Demon', 'Guest')).toBe('loss');
  expect(account.classifyResult('Guest,Demon', 'Guest')).toBe('tie');
});

test('disabled configuration never constructs a Supabase client', async () => {
  const createClient = jest.fn();
  const manager = account.createManager({
    fetchImpl: jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: false, url: null, anonKey: null }),
    }),
    supabaseLibrary: { createClient },
  });

  await expect(manager.init()).resolves.toEqual({ configured: false, session: null });
  expect(createClient).not.toHaveBeenCalled();
  expect(manager.isConfigured()).toBe(false);
});

test('a signed-in hand is written under the authenticated user id', async () => {
  const insert = jest.fn().mockResolvedValue({ error: null });
  const client = {
    auth: {
      getSession: jest.fn().mockResolvedValue({
        data: { session: { user: { id: 'user-123', email: 'player@example.com' } } },
      }),
      onAuthStateChange: jest.fn().mockReturnValue({
        data: { subscription: { unsubscribe: jest.fn() } },
      }),
    },
    from: jest.fn().mockReturnValue({ insert }),
  };
  const manager = account.createManager({
    fetchImpl: jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: true, url: 'https://db.test', anonKey: 'anon' }),
    }),
    supabaseLibrary: { createClient: jest.fn().mockReturnValue(client) },
  });

  await manager.init();
  await expect(manager.saveHand({
    mode: 'solo',
    result: 'win',
    opponent: 'Demon',
    finishType: 'showdown',
    finalStack: 112,
  })).resolves.toEqual({ saved: true });

  expect(client.from).toHaveBeenCalledWith('poker_hands');
  expect(insert).toHaveBeenCalledWith({
    user_id: 'user-123',
    mode: 'solo',
    result: 'win',
    opponent: 'Demon',
    finish_type: 'showdown',
    final_stack: 112,
  });
});

test('totals are counted by the database, not from the rows it returns', async () => {
  // Stands in for a player with 1500 hands, on a database that returns 1000 rows at most.
  const counts = { all: 1500, win: 700, tie: 20 };
  const from = (table) => {
    const query = { filter: 'all' };
    const answer = () => {
      if (table === 'profiles') return { data: { display_name: 'Ann', tutorial_hands: 3 }, error: null };
      if (query.head) return { data: null, count: counts[query.filter], error: null };
      return { data: Array.from({ length: Math.min(query.limit, 1000) }, () => ({ result: 'win' })), error: null };
    };
    return Object.assign(query, {
      select: (_columns, options = {}) => Object.assign(query, { head: options.head }),
      eq: (column, value) => Object.assign(query, column === 'result' ? { filter: value } : {}),
      order: () => query,
      limit: (limit) => Object.assign(query, { limit }),
      maybeSingle: () => query,
      then: (resolve) => resolve(answer()),
    });
  };
  const manager = account.createManager({
    fetchImpl: jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: true, url: 'https://db.test', anonKey: 'anon' }),
    }),
    supabaseLibrary: {
      createClient: () => ({
        auth: {
          getSession: async () => ({ data: { session: { user: { id: 'user-123', email: 'player@example.com' } } } }),
          onAuthStateChange: () => ({ data: { subscription: null } }),
        },
        from,
      }),
    },
  });

  await manager.init();
  const loaded = await manager.loadAccount();
  expect(loaded.stats).toEqual({ hands: 1500, wins: 700, losses: 780, ties: 20 });
  expect(loaded.recent).toHaveLength(20);
});
