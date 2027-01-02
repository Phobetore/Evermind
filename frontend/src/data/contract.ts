import type {
  Ai, Character, CharacterTile, CharacterWithLore, Conversation, ConversationFound, Energy, Installation, LibraryItem, Memory,
  Message, Outlook, Persona, ProbeResult, Service, Settings, Spending, SpendingDetail, SpentTotal, TurnEvent,
  TurnState, WayFields, WayListed, Ways,
} from "@/types";
import type {
  AiSaved, Asking, AssistInput, AssistState, BenchmarkResult, CharacterInput, ConsolidateResult,
  ConversationInput, ConversationPatch, Cut, ExportProgress, ExtractResult, ImportDone, ImportState, LoreEntryInput,
  ModelsCreate, ModelUpdate, OriginalCard, PersonaInput, PortraitSizes, PreparedExport, SavedRef, ServiceDraft,
  ServiceUpdate, SheetForm, SpendingQuery, StoredCard, TurnRequest,
} from "./types";

/** A few words kept on this device and nowhere else. It never throws: a store that cannot keep
 *  anything reads as empty, and the page goes on without what it would have held. */
export interface DeviceStore {
  /** Settled once the store can be read; the interface waits for it before it draws. When the
   *  store cannot be read it rejects with a `DataError`, and the page shown instead says why:
   *  in the person's language when its kind is one `lib/errors.ts` knows, otherwise its message
   *  as it stands. Anything but a `DataError` only reads "Something went wrong". No kind for a
   *  store exists yet: a source that brings one adds it there, in the four languages. */
  readonly ready: Promise<void>;
  /** The language the host suggests, when it has one. Read after `ready`. */
  readonly suggestedLocale: string | null;
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  keys(prefix: string): string[];
  /** True where one store serves every device of the person (the browser edition): what
   *  belongs to one screen is then kept under a name per kind of screen. */
  readonly sharedAcrossDevices?: boolean;
  /** A key changed from another window: what it held, and what it holds now. Returns the way to stop listening. */
  onChange(listener: (key: string, oldValue: string | null, newValue: string | null) => void): () => void;
}

/** Everything the interface asks of where its data lives. An edition brings one of these; the
 *  interface never learns whether it is a server across the network or something else.
 *  `connections`, `access`, `updates`, `spending`, `energy`, `onSlow`, `backup` and `restore` are the
 *  eight things an edition may not have: the interface asks before it draws any of them. */
export interface DataSource {
  /** Which edition this is: the self-hosted server, or the app on Anna. */
  readonly edition: "http" | "anna";
  /** How long the interface waits for an answer before it says none came, in ms: what a request
   *  of this edition can take on the slowest link it is used on. */
  readonly patience: number;

  characters: {
    list(): Promise<Character[]>;
    /** Every card, as the home page draws it. */
    tiles(): Promise<CharacterTile[]>;
    /** The whole portrait a tile names (`CharacterTile.portrait`), as an address to draw; null when it is no longer
     *  there. Only where a tile carries a small copy in its place: left out where its address is the portrait's own,
     *  which the browser reads by itself. */
    portrait?(name: string): Promise<string | null>;
    /** The ids of the cards whose name, tagline or description holds this text as one piece,
     *  whatever its case (toLowerCase / .lower()): "elfe brume" does not find the two words apart.
     *  An empty text finds nothing. */
    search(text: string, asking?: Asking): Promise<string[]>;
    get(id: string): Promise<CharacterWithLore>;
    /** `lore_entries` is the whole lorebook: an entry with no keyword or no text is left out.
     *  `assist_jobs`: the assistant's jobs that wrote it, whose cost then counts under its name. */
    create(
      input: CharacterInput & { lore_entries?: LoreEntryInput[]; card?: OriginalCard; assist_jobs?: string[] },
    ): Promise<Character>;
    /** `unchanged_since`: the `updated_at` of the card the form was filled from. The card saved
     *  elsewhere since, nothing is written and the save is refused, `card_changed`. */
    update(
      id: string,
      input: Partial<CharacterInput> & {
        is_favorite?: boolean; lore_entries?: LoreEntryInput[]; card?: OriginalCard; unchanged_since?: string;
      },
    ): Promise<Character>;
    /** The card the character was read from, or null for one made here. */
    card(id: string): Promise<StoredCard | null>;
    /** The characters whose card was read from a file of exactly this text (`OriginalCard.text`),
     *  the oldest first. */
    sameCard(text: string): Promise<Pick<Character, "id" | "name" | "created_at">[]>;
    /** Her calls stay in Spending under her name; `forgetName`: under no name, her
     *  conversations' titles forgotten with it. */
    remove(id: string, options?: { forgetName?: boolean }): Promise<void>;
    uploadAvatar(id: string, file: File): Promise<Character>;
    /** Hands over the copies the page made; null when the portrait changed meanwhile. */
    saveSizes(id: string, sizes: PortraitSizes, asking?: Asking): Promise<Character | null>;
    /** The card is written by a job that outlives the page: `start` answers at once, `state` says
     *  how far it is, `stop` ends it and keeps what was complete. Asked for again under the same
     *  `client_id`, `start` is the job begun the first time. */
    assist: {
      start(input: AssistInput & { client_id: string }): Promise<{ id: string }>;
      state(id: string, asking?: Asking): Promise<AssistState>;
      stop(id: string): Promise<AssistState>;
    };
  };

  personas: {
    list(): Promise<Persona[]>;
    create(input: PersonaInput): Promise<Persona>;
    update(id: string, input: Partial<PersonaInput>): Promise<Persona>;
    remove(id: string): Promise<void>;
    uploadAvatar(id: string, file: File): Promise<Persona>;
  };

  conversations: {
    list(query?: { character_id?: string }): Promise<Conversation[]>;
    /** The conversations one of whose messages, in the version shown, holds this text as one piece,
     *  whatever its case and its accents (`fold`), in the list's order, 30 at most; fewer than two
     *  characters find nothing. */
    search(text: string, asking?: Asking): Promise<ConversationFound[]>;
    get(id: string, asking?: Asking): Promise<Conversation>;
    /** All but the messages, which make a long story megabytes, for a read of what goes with them. */
    withoutMessages(id: string, asking?: Asking): Promise<Conversation>;
    create(input: ConversationInput): Promise<Conversation>;
    /** `outlivePage`: sent so that it survives the page closing (fetch keepalive), for a change
     *  flushed on pagehide. A source with nothing to cut off ignores it. */
    update(id: string, changes: ConversationPatch, options?: { outlivePage?: boolean }): Promise<Conversation>;
    /** Its calls stay in Spending under its title; `forgetName`: under no title. */
    remove(id: string, options?: { forgetName?: boolean }): Promise<void>;
    setWallpaper(id: string, file: File): Promise<Conversation>;
    clearWallpaper(id: string): Promise<Conversation>;
    /** What its AI and every other would read of it under its way, and its AI under every way,
     *  worked out without asking a model. `only: "current"`: its own pair alone. */
    outlook(id: string, options?: { only?: "current" }): Promise<Outlook>;
  };

  messages: {
    /** With `content`, `active_index` names the version the words go into, which is then shown. */
    update(id: string, changes: { content?: string; active_index?: number }): Promise<Message>;
    /** Asked for again under the same `clientId`, it is the branch made the first time. */
    branch(id: string, clientId?: string): Promise<Conversation>;
    /** The message and everything after it. */
    removeFrom(id: string): Promise<void>;
  };

  memories: {
    list(conversationId: string): Promise<Memory[]>;
    create(conversationId: string, input: { content: string; is_pinned?: boolean }): Promise<Memory>;
    update(id: string, changes: { content?: string; is_pinned?: boolean }): Promise<Memory>;
    /** Forgets the fact: where the source has `restore`, it can be given back. */
    remove(id: string): Promise<void>;
    /** The facts a person forgot, the newest first. Absent, nothing forgotten is kept. */
    forgotten?(conversationId: string): Promise<Memory[]>;
    /** A forgotten fact given back: the fact in force that says it, which may be another. */
    restore?(id: string): Promise<Memory>;
    extract(conversationId: string): Promise<ExtractResult>;
    consolidate(conversationId: string): Promise<ConsolidateResult>;
  };

  turns: {
    /** Answers once the source has the message, with the message as it was saved. */
    start(turn: TurnRequest): Promise<{ user_message: Message | null }>;
    follow(conversationId: string, onEvent: (event: TurnEvent) => void, signal?: AbortSignal): Promise<void>;
    stop(conversationId: string, asking?: Asking): Promise<void>;
    /** The reply being written for this conversation right now, asked for from this page or
     *  from another device. */
    state(conversationId: string, asking?: Asking): Promise<TurnState>;
    /** What the model writes as the player's next message, or, given `draft`, what it writes after
     *  what is typed, which the page joins to it. */
    impersonate(conversationId: string, draft?: string): Promise<{ text: string }>;
  };

  library: {
    list(): Promise<LibraryItem[]>;
    /** No request: the address a starter card's portrait can be read from with `file`. */
    avatarUrl(filename: string): string;
  };

  settings: {
    get(): Promise<Settings>;
    update(input: Partial<Settings>): Promise<Settings>;
  };

  /** The ways of playing, each written field by field: two devices changing two ways keep both. */
  ways: {
    list(): Promise<Ways>;
    /** `name` only for a way a person made. */
    update(id: string, changes: Partial<WayFields> & { name?: string }): Promise<WayListed>;
    copy(from: string, name: string): Promise<WayListed>;
    /** Only a way a person made: the conversations that play it move to the way offered. */
    remove(id: string): Promise<{ moved: number; to: string }>;
    /** A built-in way back to its own figures. */
    reset(id: string): Promise<WayListed>;
    setDefault(id: string): Promise<Ways>;
  };

  /** An image the source serves, such as a portrait, as a file to draw or to send back. */
  file(url: string, asking?: Asking): Promise<File>;

  /** What this device keeps for itself: drafts, a message on its way, the chosen language. */
  readonly device: DeviceStore;

  /** Whether an image of another site may be shown when the person taps it: false where the host
   *  blocks every image from another site. */
  readonly remoteImages: boolean;

  /** Services (a server and its key) and the AIs on them. The name stays: it is what every screen
   *  asks for before it draws anything of the AIs. */
  connections?: {
    services: {
      list(): Promise<Service[]>;
      update(id: string, input: ServiceUpdate): Promise<Service>;
      /** Only a service that holds no AI. */
      remove(id: string): Promise<void>;
    };
    models: {
      list(): Promise<Ai[]>;
      /** The service (new, or saved) and its AIs in one write; with `conversation_id`, that
       *  conversation is given the last of them. */
      create(input: ModelsCreate): Promise<{ service: Service; models: Ai[]; conversation: Conversation | null }>;
      update(id: string, input: ModelUpdate): Promise<AiSaved>;
      remove(id: string): Promise<void>;
      /** What the server says of it now; a read that fails keeps what was read before. `fresh`:
       *  past the list the server keeps for ten minutes. */
      refresh(id: string, options?: { fresh?: boolean }): Promise<{ model: Ai; read_ok: boolean; error: { kind: string; message: string } | null }>;
      benchmark(id: string): Promise<BenchmarkResult>;
      /** A reply seen read only from its end, at this size: the AI is counted at it from now on. */
      observed(id: string, tokens: number): Promise<AiSaved>;
    };
    /** Saves nothing. A SavedRef: the saved service as it is. `fresh`: past the server's cache. */
    probe(ref: SavedRef | ServiceDraft, options?: { fresh?: boolean; asking?: Asking }): Promise<ProbeResult>;
  };

  updates?: {
    get(): Promise<Installation>;
  };

  /** What the calls to the AIs cost, as sums: never a list of them one by one. Absent, no line of
   *  Spending is drawn anywhere. Days are the device's; the source says its zone. */
  spending?: {
    summary(q: SpendingQuery, asking?: Asking): Promise<Spending>;
    /** One line opened: `key` is its id, "" for the drafts of cards not saved yet. */
    detail(q: SpendingQuery & { cut: Cut; key: string }, asking?: Asking): Promise<SpendingDetail>;
    /** One AI, one character or one conversation, over the last 30 days or since the start; every
     *  call when none is named. */
    total(q: { model?: string; card?: string; conversation?: string; days: 30 | "all" }): Promise<SpentTotal>;
    /** Every call of the period, one a line: the one view call by call, and it leaves the page.
     *  `sheet`: the form a spreadsheet on the device opens; without it, the form a program reads. */
    exportCsv(q: SpendingQuery, sheet?: SheetForm): Promise<{ blob: Blob; filename: string }>;
    /** Without `before`, everything. `dryRun`: what would go, and nothing goes. */
    clear(q: { before?: string; dryRun: boolean }): Promise<
      { calls: number; first: string | null; last: string | null } | { deleted: number; since: string }>;
    /** The calls of a conversation, or of a character and its conversations, keep their money
     *  without the name. */
    forget(cut: "conversation" | "card", key: string): Promise<{ forgotten: number }>;
  };

  /** What the actions of no conversation will take of the person's Energy, said before they are asked for: those of a
   *  conversation come with its outlook (`Outlook.current.energy`). Absent, nothing of it is drawn anywhere. */
  energy?: {
    /** What a card asked for now would take. */
    card(input: Pick<AssistInput, "prompt" | "kind" | "existing">): Promise<Energy>;
    /** What an automatic update of the memory takes, on a long story under the way offered. */
    update(): Promise<Energy>;
    /** What is left, as the host last said it; null when it does not. `fresh`: asked again past a minute. */
    left(options?: { fresh?: boolean }): Promise<number | null>;
    /** Told when what an action was said to take has moved, whatever it is: the host's list came only once it was said, or has
     *  changed the price. Gives back what stops the telling. */
    onPrices(hear: () => void): () => void;
    /** Told of each automatic update of a memory this page makes, as it leaves, with what it is foreseen to take, and once it
     *  is over: `took`, what the host said it took, null when it did not say of all of it; `kept`, whether anything of it
     *  was written and still stands. One that leaves why it stopped in the conversation (`memory_error`) is told of as over
     *  whether or not it was told of as it left: so is one too dear to leave by itself, and the last that a closed page may
     *  lose. Gives back what stops the telling. */
    onUpdate(
      hear: (said: { conversation_id: string } & (
        { over: false; energy: Energy } | { over: true; took: number | null; kept: boolean }
      )) => void,
    ): () => void;
  };

  /** Told when what the person did is not done after three seconds, however many calls of the storage it takes, or when one
   *  call has gone unanswered that long; and when nothing is waited for any more: one sign for whatever was written that
   *  shows nothing of itself meanwhile. Gives back what stops the telling. Absent where a
   *  call is answered in a few milliseconds. */
  onSlow?(hear: (slow: boolean) => void): () => void;

  /** Everything the person has here, made into files they take to an Evermind of their own. Absent
   *  where it is on a machine of theirs already. */
  backup?: {
    /** Reads it all and changes none of it. `signal` stops it, and it then rejects with the signal's
     *  reason; it gives every file or none. The files are in the page's memory, and go with what is
     *  given back: a download is the caller's to start, on the person's tap. */
    prepare(onProgress: (at: ExportProgress) => void, signal: AbortSignal): Promise<PreparedExport>;
  };

  /** Brings in the files a `backup` made (docs/EXPORT-FORMAT.md, "Importing over the API"). One import
   *  at a time, and it outlives the page: nothing is written before `confirm`. Absent where there is
   *  nothing to bring in from elsewhere. */
  restore?: {
    /** Refuses what `send` would refuse of files of that many bytes: asked first, as a browser reads no
     *  refusal before it has sent them all. Refused because another import is not finished, the error's
     *  `id` is that one's, once its files are there. */
    place(size: number, asking?: Asking): Promise<void>;
    /** `labels`: the names of the built-in ways in the language of the page, by their ids. `onProgress`
     *  is told of the bytes sent. `signal` stops it, and it then rejects with the signal's reason. */
    send(
      files: readonly File[], labels: Record<string, string>,
      onProgress: (sent: number, total: number) => void, signal: AbortSignal,
    ): Promise<{ id: string }>;
    state(id: string, asking?: Asking): Promise<ImportState>;
    /** Has it written; where it is then. Said twice, it is the same yes. */
    confirm(id: string, asking?: Asking): Promise<ImportState>;
    /** Gives it up, as long as it was not confirmed: nothing is left of it. */
    cancel(id: string, asking?: Asking): Promise<void>;
    /** Those that were done, the last one first. */
    done(asking?: Asking): Promise<ImportDone[]>;
  };

  access?: {
    status(): Promise<{ enabled: boolean; authenticated: boolean }>;
    login(password: string): Promise<void>;
    logout(): Promise<void>;
    logoutEverywhere(): Promise<void>;
  };
}
