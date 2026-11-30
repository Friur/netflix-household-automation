import Imap from 'imap';
import { simpleParser, type ParsedMail } from 'mailparser';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';

import { MailboxError } from './errors.js';
import { logger, describeCause } from './logger.js';
import playwrightAutomation, { closeBrowser, parseConfirmationUrl } from './playwrightAutomation.js';

// --- Configuração -----------------------------------------------------------

/** Rede de segurança para o caso do IDLE não entregar o push. O IDLE é o
 *  mecanismo primário; o polling só cobre falhas do push. */
const POLLING_SECONDS = Number(process.env.POLLING_INTERVAL_SECONDS) || 60;
/** Pasta IMAP monitorada. */
const IMAP_MAILBOX = process.env.IMAP_MAILBOX?.trim() || 'INBOX';
/** Teto da fila. Se o Playwright travar, o polling continua empilhando. */
const MAX_QUEUE_SIZE = Number(process.env.MAX_QUEUE_SIZE) || 50;

/**
 * Modo de simulação, para conferir a configuração antes de confiar nela.
 * Registra o que faria, mas não clica no link nem move o e-mail para a lixeira —
 * e não marca como lido, para o e-mail continuar disponível na rodada real.
 */
const DRY_RUN = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 300_000;
const MAX_RECONNECT_ATTEMPTS = Number(process.env.MAX_RECONNECT_ATTEMPTS) || 20;
/** Quanto uma conexão precisa durar para o orçamento de reconexão ser zerado. */
const STABLE_CONNECTION_MS = 60_000;
/** Prazo máximo para o desligamento gracioso antes de sair à força. */
const SHUTDOWN_TIMEOUT_MS = 5_000;
/** Prazo máximo para um ciclo de busca+download de e-mails terminar. */
const FETCH_TIMEOUT_MS = 120_000;
const IMAP_COMMAND_TIMEOUT_MS = 30_000;

/** Lê uma variável de lista separada por `|`, aceitando o nome no plural
 *  (preferido) ou no singular, que é o que a documentação antiga usava. */
function readList(...names: string[]): string[] {
  for (const name of names) {
    const raw = process.env[name];
    if (raw && raw.trim().length > 0) {
      return raw.split('|').map((item) => item.trim()).filter((item) => item.length > 0);
    }
  }
  return [];
}

function createImapInstance(): Imap {
  const host = process.env.IMAP_HOST ?? '';
  return new Imap({
    user: process.env.IMAP_USER ?? '',
    password: process.env.IMAP_PASSWORD ?? '',
    host,
    port: Number(process.env.IMAP_PORT) || 993,
    tls: true,
    tlsOptions: { rejectUnauthorized: true, servername: isIP(host) ? undefined : host },
    // Prazo para ESTABELECER a conexão (não é timer de reconexão). Precisa ser
    // curto para que um handshake travado falhe rápido e caia no backoff.
    connTimeout: 30_000,
    authTimeout: 15_000,
    keepalive: {
      interval: 60_000, // NOOP a cada 60s para manter a conexão viva
      idleInterval: 600_000, // reemite o IDLE a cada 10 minutos
    },
  });
}

// --- Estado -----------------------------------------------------------------

type MailSession = { client: Imap; disconnected: AbortController; trashFolder?: string };
type QueueItem = { uid: number; mail: ParsedMail; session: MailSession };
/** O que aconteceu com um e-mail. Governa o log — nunca a deleção. */
type Outcome = 'processado' | 'ignorado' | 'falhou' | 'simulado';

// Recriada a cada reconexão: uma conexão node-imap encerrada não é reutilizável.
let session: MailSession | undefined;

let isSearching = false;
let searchAgainWhenDone = false;

const queue: QueueItem[] = [];
let isDrainingQueue = false;

let pollingInterval: NodeJS.Timeout | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let stabilityTimer: NodeJS.Timeout | null = null;
let connectionGeneration = 0;
let reconnectAttempts = 0;
let isShuttingDown = false;

function imapCommand<T>(
  current: MailSession,
  operation: string,
  run: (callback: (err: Error | null, result: T) => void) => void,
): Promise<T> {
  const signal = current.disconnected.signal;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();

    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener('abort', onDisconnect);
    }

    function onDisconnect() {
      cleanup();
      reject(signal.reason);
    }

    const timer = setTimeout(() => {
      cleanup();
      reject(new MailboxError(`Tempo limite da operação IMAP: ${operation}`));
      current.client.destroy();
    }, IMAP_COMMAND_TIMEOUT_MS);

    signal.addEventListener('abort', onDisconnect, { once: true });
    try {
      run((err, result) => {
        cleanup();
        if (err) reject(new MailboxError(operation, { cause: err }));
        else resolve(result);
      });
    } catch (cause) {
      cleanup();
      reject(new MailboxError(operation, { cause }));
    }
  });
}

async function findTrashFolder(current: MailSession): Promise<string> {
  const configured = process.env.IMAP_TRASH_FOLDER;
  if (configured) return configured;
  if (current.trashFolder) return current.trashFolder;

  const boxes = await imapCommand<Imap.MailBoxes>(current, 'Não foi possível listar as pastas', (done) => {
    current.client.getBoxes(done);
  });
  const candidates = ['Trash', 'Lixeira', 'Papelera', 'Corbeille'];
  for (const gmailKey of ['[Gmail]', '[Google Mail]']) {
    const parent = boxes[gmailKey];
    const name = candidates.find((candidate) => parent?.children?.[candidate]);
    if (parent && name) {
      current.trashFolder = `${gmailKey}${parent.delimiter}${name}`;
      return current.trashFolder;
    }
  }

  const name = candidates.find((candidate) => boxes[candidate]);
  if (name) {
    current.trashFolder = name;
    return name;
  }
  throw new MailboxError('Pasta da lixeira não encontrada; defina IMAP_TRASH_FOLDER no .env');
}

async function moveToTrash({ uid, session: current }: QueueItem): Promise<void> {
  const folder = await findTrashFolder(current);
  await imapCommand<void>(current, `Falha ao mover o UID ${uid}`, (done) => {
    current.client.move(uid, folder, (err) => done(err, undefined));
  });
  logger.info(`E-mail UID ${uid} movido para ${folder}`);
}

// Fonte da regex de URL, sem flag `g`: criar um novo RegExp por chamada é a
// única forma segura de usar matchAll sem risco de lastIndex vazando entre
// execuções (regex com `g` compartilhada é stateful e frágil em código async).
const URL_PATTERN = /https?:\/\/[^\s<>"'[\]()]+/;

// --- Processamento ----------------------------------------------------------

async function processEmail({ mail }: QueueItem, targetSubjects: string[]): Promise<Outcome> {
  const subject = mail.subject?.trim() ?? '';
  const sender = mail.from?.text ?? 'remetente desconhecido';

  // Comparação nos dois sentidos, como no comportamento original.
  // Pré-computa o lowercase do subject para evitar recalcular a cada iteração.
  const subjectLower = subject.toLowerCase();
  const matchesSubject = targetSubjects.some((t) => {
    const tl = t.toLowerCase();
    return subjectLower.includes(tl) || tl.includes(subjectLower);
  });

  if (!matchesSubject) {
    logger.info(`Assunto fora do filtro, nada a fazer: "${subject}" (de ${sender})`);
    return 'ignorado';
  }

  logger.info(`Processando e-mail de ${sender}: "${subject}"`);

  // O link pode estar na parte de texto ou na de HTML, dependendo do provedor.
  // Novo RegExp a cada chamada: regex com flag `g` é stateful; compartilhá-la
  // entre chamadas assíncronas faria o lastIndex vazar entre execuções.
  const body = `${mail.text ?? ''}\n${mail.html || ''}`;
  const urlRe = new RegExp(URL_PATTERN.source, 'gi');
  // Percorre o iterador diretamente, sem alocar um array intermediário de links.
  let target: URL | undefined;
  for (const [match] of body.matchAll(urlRe)) {
    target = parseConfirmationUrl(match.replace(/&amp;/g, '&'));
    if (target) break;
  }

  if (!target) {
    logger.warn('Nenhum link válido de update-primary-location encontrado no e-mail');
    return 'ignorado';
  }

  try {
    const url = target.href;
    logger.info(`Link da Netflix encontrado: ${url}`);

    if (DRY_RUN) {
      logger.info('[SIMULAÇÃO] O link NÃO foi aberto e o e-mail NÃO será apagado');
      return 'simulado';
    }

    await playwrightAutomation(url);
    return 'processado';
  } catch (cause) {
    logger.error('Não foi possível atualizar a residência', cause);
    return 'falhou';
  }
}

function enqueue(item: QueueItem) {
  if (queue.length >= MAX_QUEUE_SIZE) {
    // Descarta o mais antigo: um link de verificação recente vale mais que um
    // que já ficou parado na fila.
    const dropped = queue.shift();
    logger.warn(`Fila cheia (${MAX_QUEUE_SIZE}); descartando o e-mail UID ${dropped?.uid}`);
  }
  queue.push(item);
  logger.info(`E-mail UID ${item.uid} na fila (${queue.length} aguardando)`);
}

async function drainQueue(targetSubjects: string[]): Promise<void> {
  if (isDrainingQueue || queue.length === 0) return;
  isDrainingQueue = true;

  try {
    while (queue.length > 0) {
      const item = queue.shift()!;

      let outcome: Outcome;
      try {
        outcome = await processEmail(item, targetSubjects);
      } catch (cause) {
        outcome = 'falhou';
        logger.error(`Erro inesperado no e-mail UID ${item.uid}`, cause);
      }

      if (outcome === 'processado') {
        logger.info(`E-mail UID ${item.uid}: residência atualizada`);
      } else if (outcome === 'falhou') {
        logger.warn(`E-mail UID ${item.uid}: processamento FALHOU`);
      }

      if (DRY_RUN) {
        logger.info(`[SIMULAÇÃO] E-mail UID ${item.uid} permanece na caixa, não lido`);
        continue;
      }

      // Política de caixa de entrada, definida pelo dono do projeto: todo e-mail
      // que a busca retornar vai para a lixeira — processado, ignorado ou com
      // falha. É intencional, para a caixa não encher; a Netflix reenvia o link
      // quando é preciso. O `outcome` acima governa só o que é registrado.
      try {
        await moveToTrash(item);
      } catch (cause) {
        logger.error(`Não foi possível mover o e-mail UID ${item.uid} para a lixeira`, cause);
      }
    }
  } finally {
    isDrainingQueue = false;
  }
}

// --- Busca de e-mails -------------------------------------------------------

/** Monta o critério IMAP, aninhando OR quando há mais de um remetente. */
function buildSearchCriteria(addresses: string[]): unknown[] {
  if (addresses.length === 0) return ['UNSEEN'];

  const criteria = addresses
    .map((addr): unknown => ['HEADER', 'FROM', addr])
    .reduce((acc, cur) => ['OR', acc, cur]);
  return ['UNSEEN', criteria];
}

function fetchAndParse(current: MailSession, uids: number[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const signal = current.disconnected.signal;
    if (signal.aborted) {
      resolve();
      return;
    }
    const onDisconnect = () => finish();
    signal.addEventListener('abort', onDisconnect, { once: true });

    // Sem este guarda, um servidor que para no meio da entrega (ou devolve
    // menos atributos do que o node-imap pediu, caso em que a mensagem nunca
    // emite 'end') deixaria esta promise pendente para sempre — e com ela
    // isSearching travado em true, parando o listener em silêncio.
    const guard = setTimeout(() => {
      finish(`A busca de ${uids.length} e-mail(s) não terminou em ${FETCH_TIMEOUT_MS / 1_000}s; ciclo abortado`);
      current.client.destroy();
    }, FETCH_TIMEOUT_MS);

    function finish(errorMessage?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      signal.removeEventListener('abort', onDisconnect);
      if (errorMessage) logger.error(errorMessage);
      resolve();
    }

    const pending: Promise<void>[] = [];
    // Em simulação não marcamos como lido: o e-mail precisa continuar UNSEEN
    // para a rodada real encontrá-lo depois.
    let fetcher: Imap.ImapFetch;
    try {
      fetcher = current.client.fetch(uids, { bodies: '', markSeen: !DRY_RUN });
    } catch (cause) {
      reject(cause);
      finish();
      return;
    }

    fetcher.on('message', (msg) => {
      let uid: number | undefined;
      let parsing: Promise<ParsedMail> | undefined;

      msg.on('attributes', (attrs) => {
        uid = attrs.uid;
      });

      msg.on('body', (stream) => {
        parsing = simpleParser(stream as Readable);
      });

      pending.push(
        new Promise<void>((done) => {
          msg.once('end', () => {
            void (async () => {
              try {
                if (!parsing) {
                  logger.warn('Mensagem sem corpo; descartada');
                  return;
                }
                const mail = await parsing;
                if (uid === undefined) {
                  logger.warn(`Mensagem sem UID ("${mail.subject ?? 'sem assunto'}"); descartada`);
                  return;
                }
                if (!settled) enqueue({ uid, mail, session: current });
              } catch (cause) {
                logger.error('Falha ao interpretar o e-mail', cause);
              } finally {
                done();
              }
            })();
          });
        }),
      );
    });

    fetcher.once('error', (cause) => {
      logger.error('Erro ao buscar os e-mails', cause);
      finish();
    });

    fetcher.once('end', () => {
      void Promise.all(pending).then(() => finish());
    });
  });
}

async function handleEmails(current: MailSession): Promise<void> {
  if (current.disconnected.signal.aborted) return;
  if (isSearching) {
    searchAgainWhenDone = true;
    return;
  }

  const targetSubjects = readList('TARGET_EMAIL_SUBJECTS', 'TARGET_EMAIL_SUBJECT');
  if (targetSubjects.length === 0) {
    logger.error('TARGET_EMAIL_SUBJECTS não configurado; nada será processado');
    return;
  }

  const targetAddresses = readList('TARGET_EMAIL_ADDRESSES', 'TARGET_EMAIL_ADDRESS');
  if (targetAddresses.length === 0) {
    logger.error('TARGET_EMAIL_ADDRESSES não configurado; nada será processado');
    return;
  }

  isSearching = true;
  try {
    const uids = await imapCommand<number[]>(current, 'Busca IMAP falhou', (done) => {
      current.client.search(buildSearchCriteria(targetAddresses), (err, results) => done(err, results ?? []));
    });

    if (uids.length > 0) {
      await fetchAndParse(current, uids);
    }
  } catch (cause) {
    logger.error('Falha ao consultar a caixa de entrada', cause);
  } finally {
    if (!current.disconnected.signal.aborted) isSearching = false;
  }

  await drainQueue(targetSubjects);

  if (!current.disconnected.signal.aborted && searchAgainWhenDone) {
    searchAgainWhenDone = false;
    await handleEmails(current);
  }
}

// --- Conexão e reconexão ----------------------------------------------------
// Backoff exponencial com jitter, recriando a instância do Imap. O
// `restart: unless-stopped` do Docker fica como último recurso: só desistimos
// depois de MAX_RECONNECT_ATTEMPTS falhas seguidas.

function teardownConnection() {
  if (pollingInterval) {
    clearInterval(pollingInterval);
    pollingInterval = null;
  }
  if (stabilityTimer) {
    clearTimeout(stabilityTimer);
    stabilityTimer = null;
  }
  session?.disconnected.abort(new MailboxError('Conexão IMAP encerrada'));
  isSearching = false;
  searchAgainWhenDone = false;
}

function scheduleReconnect(reason: string) {
  if (isShuttingDown || reconnectTimer) return;

  reconnectAttempts += 1;

  if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
    logger.error(
      `${reason}. ${MAX_RECONNECT_ATTEMPTS} tentativas de reconexão falharam em sequência; ` +
        'encerrando com código 1 para o supervisor assumir.',
    );
    process.exit(1);
  }

  const exponential = Math.min(RECONNECT_BASE_MS * 2 ** (reconnectAttempts - 1), RECONNECT_MAX_MS);
  // Jitter de 50–100%, para várias instâncias não baterem no servidor juntas.
  const delay = Math.round(exponential * (0.5 + Math.random() * 0.5));

  logger.warn(
    `${reason}. Reconectando em ${(delay / 1000).toFixed(1)}s ` +
      `(tentativa ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`,
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectImap();
  }, delay);
}

function connectImap() {
  if (isShuttingDown) return;

  const generation = ++connectionGeneration;
  // Handlers de conexões antigas se auto-silenciam: sem isto, o `close` de uma
  // conexão morta agendaria reconexão em cima de uma conexão nova e saudável.
  const isStale = () => generation !== connectionGeneration || current.disconnected.signal.aborted;

  const imap = createImapInstance();
  const current: MailSession = { client: imap, disconnected: new AbortController() };
  session = current;

  const onDisconnect = (reason: string) => {
    if (isStale()) return;
    teardownConnection();
    scheduleReconnect(reason);
  };

  imap.once('ready', () => {
    if (isStale()) return;

    imap.openBox(IMAP_MAILBOX, false, (err) => {
      if (isStale()) return;

      if (err) {
        logger.error(`Erro ao abrir a pasta ${IMAP_MAILBOX}`, err);
        try {
          imap.end();
        } catch {
          // a conexão já pode estar caindo; o agendamento abaixo cobre o caso
        }
        onDisconnect(`Falha ao abrir a pasta ${IMAP_MAILBOX}`);
        return;
      }

      logger.info(`Conexão IMAP pronta, escutando e-mails em ${IMAP_MAILBOX}`);

      // O orçamento de reconexão só zera depois que a conexão provar que se
      // mantém de pé — senão um servidor que aceita e derruba em seguida nunca
      // sofreria backoff nenhum.
      stabilityTimer = setTimeout(() => {
        stabilityTimer = null;
        reconnectAttempts = 0;
      }, STABLE_CONNECTION_MS);

      imap.on('mail', () => {
        void handleEmails(current);
      });

      pollingInterval = setInterval(() => {
        void handleEmails(current);
      }, POLLING_SECONDS * 1_000);

      // Varre uma vez de imediato: podem ter chegado e-mails enquanto
      // estávamos desconectados.
      void handleEmails(current);
    });
  });

  imap.on('error', (err: Error) => {
    if (isStale()) return;
    logger.error('Erro de IMAP', err);
    onDisconnect('Conexão IMAP falhou');
  });

  // node-imap emite os dois; scheduleReconnect é idempotente via reconnectTimer.
  imap.on('close', () => onDisconnect('Conexão IMAP fechada'));
  imap.on('end', () => onDisconnect('Conexão IMAP encerrada'));

  imap.connect();
}

// --- Desligamento -----------------------------------------------------------

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`${signal} recebido, encerrando o listener IMAP...`);

  // Rede de segurança: se o fechamento gracioso travar, saímos assim mesmo
  // antes do supervisor perder a paciência e mandar SIGKILL.
  const guard = setTimeout(() => {
    logger.warn('Desligamento gracioso demorou demais; saindo à força');
    process.exit(0);
  }, SHUTDOWN_TIMEOUT_MS);
  guard.unref();

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  teardownConnection();

  connectionGeneration += 1; // silencia os handlers da conexão atual
  try {
    session?.client.end();
  } catch {
    // encerrando de qualquer forma
  }

  await closeBrowser();
  process.exit(0);
}

// --- Início -----------------------------------------------------------------

function isConfigured(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(trimmed && trimmed !== 'changeme');
}

function validateEnv(): void {
  const invalid: string[] = [];

  for (const name of ['IMAP_USER', 'IMAP_PASSWORD', 'IMAP_HOST']) {
    if (!isConfigured(process.env[name])) invalid.push(name);
  }

  const addresses = readList('TARGET_EMAIL_ADDRESSES', 'TARGET_EMAIL_ADDRESS');
  if (addresses.length === 0 || addresses.every((item) => item === 'changeme')) {
    invalid.push('TARGET_EMAIL_ADDRESSES');
  }

  const subjects = readList('TARGET_EMAIL_SUBJECTS', 'TARGET_EMAIL_SUBJECT');
  if (subjects.length === 0 || subjects.every((item) => item === 'changeme')) {
    invalid.push('TARGET_EMAIL_SUBJECTS');
  }

  if (invalid.length > 0) {
    logger.error(
      `Variáveis obrigatórias ausentes ou com valor "changeme" no .env: ${invalid.join(', ')}`,
    );
    process.exit(1);
  }
}

(function main() {
  validateEnv();
  logger.info('Iniciando o listener IMAP da automação Netflix');
  logger.info(`Polling de reserva a cada ${POLLING_SECONDS}s (o IDLE é o mecanismo primário)`);
  if (DRY_RUN) {
    logger.warn('MODO SIMULAÇÃO ativo: nenhum link será aberto e nenhum e-mail será apagado');
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error(`Promise rejeitada sem tratamento: ${describeCause(reason)}`);
  });

  connectImap();
})();
