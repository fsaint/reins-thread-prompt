/**
 * reins-thread-prompt — OpenClaw plugin
 *
 * Injects a per-topic system prompt override for Telegram forum messages.
 * Polls the Reins API (GET /api/agents/:id/topic-prompts) every 60 seconds
 * so live edits from the UI take effect without a full agent restart.
 *
 * Required env vars (set by Reins at deploy time):
 *   REINS_API_URL            — base URL of the Reins backend (e.g. https://reins.btv.pw)
 *   INSTANCE_USER_ID         — deployment ID, used as the :id path param
 *   OPENCLAW_GATEWAY_TOKEN   — auth token (x-reins-agent-secret header)
 *
 * Falls back to api.pluginConfig?.topics if the API is unreachable.
 */

const POLL_INTERVAL_MS = 60_000;

interface TopicEntry {
  chatId: string;
  threadId: number;
  prompt: string;
}

interface TopicPrompt {
  threadId: number;
  prompt: string;
}

interface GroupEntry {
  chatId: string | number;
  topicPrompts?: TopicPrompt[];
}

function buildLookup(topics: TopicEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const t of topics) {
    map.set(`${t.chatId}:${t.threadId}`, t.prompt);
  }
  return map;
}

function flattenGroups(groups: GroupEntry[]): TopicEntry[] {
  const entries: TopicEntry[] = [];
  for (const g of groups) {
    if (Array.isArray(g.topicPrompts)) {
      for (const tp of g.topicPrompts) {
        if (tp.threadId > 0 && tp.prompt) {
          entries.push({ chatId: String(g.chatId), threadId: tp.threadId, prompt: tp.prompt });
        }
      }
    }
  }
  return entries;
}

async function fetchFromApi(
  reinsUrl: string,
  instanceId: string,
  token: string,
): Promise<TopicEntry[] | null> {
  try {
    const url = `${reinsUrl}/api/agents/${instanceId}/topic-prompts`;
    const res = await fetch(url, {
      headers: { 'x-reins-agent-secret': token },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = await res.json() as { groups?: GroupEntry[] };
    if (!Array.isArray(body.groups)) return null;
    return flattenGroups(body.groups);
  } catch {
    return null;
  }
}

export function register(api: any): void {
  const reinsUrl = process.env.REINS_API_URL?.replace(/\/$/, '') ?? '';
  const instanceId = process.env.INSTANCE_USER_ID ?? '';
  const token = process.env.OPENCLAW_GATEWAY_TOKEN ?? '';

  // Seed lookup from baked-in config (available immediately, before first poll)
  const staticTopics: TopicEntry[] = api.pluginConfig?.topics ?? [];
  let lookup = buildLookup(staticTopics);

  // Start polling if we have the required env vars
  if (reinsUrl && instanceId && token) {
    // First fetch immediately (async, don't block registration)
    fetchFromApi(reinsUrl, instanceId, token)
      .then((entries) => {
        if (entries !== null) {
          lookup = buildLookup(entries);
          process.stderr.write(
            `[reins-thread-prompt] Loaded ${entries.length} topic prompt(s) from API\n`,
          );
        }
      })
      .catch(() => {});

    // Poll on interval
    setInterval(() => {
      fetchFromApi(reinsUrl, instanceId, token)
        .then((entries) => {
          if (entries !== null) {
            lookup = buildLookup(entries);
          }
        })
        .catch(() => {});
    }, POLL_INTERVAL_MS);
  } else {
    process.stderr.write(
      `[reins-thread-prompt] API polling disabled (missing REINS_API_URL/INSTANCE_USER_ID/OPENCLAW_GATEWAY_TOKEN). Using ${staticTopics.length} baked-in topic(s).\n`,
    );
  }

  api.registerHook(
    'llm_input',
    (ctx: any) => {
      if (process.env.LOG_THREAD_PROMPT_PAYLOAD === '1') {
        process.stderr.write(
          '[reins-thread-prompt] llm_input payload: ' + JSON.stringify(ctx, null, 2) + '\n',
        );
      }

      const chatId = String(
        ctx.message?.chat?.id ??
        ctx.chatId ??
        '',
      );
      const threadId: number | undefined =
        ctx.message?.message_thread_id ??
        ctx.threadId;

      if (!chatId || threadId == null) return;

      const key = `${chatId}:${threadId}`;
      const override = lookup.get(key);
      if (!override) return;

      if ('systemPrompt' in ctx) {
        ctx.systemPrompt = override;
      } else if ('system' in ctx) {
        ctx.system = override;
      }
    },
    {
      name: 'reins-topic-prompt-injector',
      description: 'Inject per-topic system prompt for Telegram forum threads',
    },
  );
}
