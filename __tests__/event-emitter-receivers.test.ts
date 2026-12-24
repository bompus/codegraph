import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';

/**
 * The EventEmitter pass (`x.on('e', handler)` ↔ `y.emit('e')`) pairs an emit
 * with the handlers registered on the same object, not with every handler of
 * that event name (#2973):
 *  - the handler is the function the registration names in its own scope,
 *    never a namesake in another file;
 *  - two module-level emitters are two channels; an emitter a module exports
 *    is one channel with everything that imports it;
 *  - `this` in a class method, a `new C()` binding and a typed parameter are
 *    instances of C, and a method of a base class emits on its subclasses' too;
 *  - a receiver the code ties to nothing pairs only within its own file;
 *  - every edge carries the line of its `emit` and its own registration site.
 */

type Files = Record<string, string>;

interface EmitterEdge {
  from: string;
  fromFile: string;
  to: string;
  toFile: string;
  line: number | null;
  event: string;
  registeredAt: string;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function emitterEdges(files: Files): Promise<EmitterEdge[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-emitter-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  const cg = await CodeGraph.init(root, { silent: true });
  try {
    await cg.indexAll();
    const db = (cg as any).db.db;
    return db
      .prepare(
        `SELECT s.name AS "from", s.file_path AS fromFile, t.name AS "to", t.file_path AS toFile, e.line AS line,
                json_extract(e.metadata, '$.event') AS event, json_extract(e.metadata, '$.registeredAt') AS registeredAt
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE e.provenance = 'heuristic' AND json_extract(e.metadata, '$.synthesizedBy') = 'event-emitter'
         ORDER BY s.file_path, s.name, t.file_path, t.name`
      )
      .all() as EmitterEdge[];
  } finally {
    cg.close();
  }
}

const hop = (e: EmitterEdge): string => `${e.from}@${e.fromFile} -> ${e.to}@${e.toFile}`;

describe('EventEmitter synthesis pairs an emit with its own object (#2973)', () => {
  it('links each module emitter to its own same-named handler, at the emit line and its own registration', async () => {
    const edges = await emitterEdges({
      'src/a_cart.js': [
        "const EventEmitter = require('events')",
        'const cart = new EventEmitter()',
        "function handleSave () { return 'cart' }",
        "cart.on('save', handleSave)",
        "function saveCart () { cart.emit('save') }",
      ].join('\n'),
      'src/b_profile.js': [
        "const EventEmitter = require('events')",
        'const profile = new EventEmitter()',
        "function handleSave () { return 'profile' }",
        "profile.on('save', handleSave)",
        "function saveProfile () { profile.emit('save') }",
      ].join('\n'),
    });
    expect(edges.map(hop)).toEqual([
      'saveCart@src/a_cart.js -> handleSave@src/a_cart.js',
      'saveProfile@src/b_profile.js -> handleSave@src/b_profile.js',
    ]);
    expect(edges.map((e) => [e.line, e.event, e.registeredAt])).toEqual([
      [5, 'save', 'src/a_cart.js:4'],
      [5, 'save', 'src/b_profile.js:4'],
    ]);
  });

  it('keeps two emitters that share an event name apart when their handlers differ', async () => {
    const edges = await emitterEdges({
      'src/a_cart.js': [
        "const EventEmitter = require('events')",
        'const cart = new EventEmitter()',
        "function onCartSaved () { return 'cart' }",
        "cart.on('save', onCartSaved)",
        "function saveCart () { cart.emit('save') }",
      ].join('\n'),
      'src/b_profile.js': [
        "const EventEmitter = require('events')",
        'const profile = new EventEmitter()',
        "function onProfileSaved () { return 'profile' }",
        "profile.on('save', onProfileSaved)",
        "function saveProfile () { profile.emit('save') }",
      ].join('\n'),
    });
    expect(edges.map(hop)).toEqual([
      'saveCart@src/a_cart.js -> onCartSaved@src/a_cart.js',
      'saveProfile@src/b_profile.js -> onProfileSaved@src/b_profile.js',
    ]);
  });

  it('takes the handler the registration can see, never a namesake inside another function', async () => {
    const edges = await emitterEdges({
      'src/bus.js': "const { EventEmitter } = require('events');\nconst bus = new EventEmitter();\nmodule.exports = { bus };\n",
      // The file's own `listener`, registered twice, beside one a helper declares for itself.
      'src/own.js': [
        "const { bus } = require('./bus');",
        'function listener() { return 1; }',
        'function helper() {',
        '  function listener() { return 2; }',
        '  return listener();',
        '}',
        'function wire() {',
        "  bus.on('first', listener);",
        "  bus.on('second', listener);",
        '}',
        "function fire() { bus.emit('first'); }",
        "function fireAgain() { bus.emit('second'); }",
        'module.exports = { wire, helper, fire, fireAgain };',
      ].join('\n'),
      // An imported `onSave`, registered twice; the file's only function of the name is a helper's own.
      'src/saves.js': 'function onSave() { return 1; }\nmodule.exports = { onSave };\n',
      'src/imported.js': [
        "const { bus } = require('./bus');",
        "const { onSave } = require('./saves');",
        'function wireSaves() {',
        "  bus.on('third', onSave);",
        "  bus.on('fourth', onSave);",
        '}',
        'function other() {',
        '  function onSave() { return 2; }',
        '  return onSave();',
        '}',
        "function save() { bus.emit('third'); }",
        "function saveAgain() { bus.emit('fourth'); }",
        'module.exports = { wireSaves, other, save, saveAgain };',
      ].join('\n'),
    });
    expect(edges.map((e) => `${hop(e)} ${e.event}`).sort()).toEqual([
      'fire@src/own.js -> listener@src/own.js first',
      'fireAgain@src/own.js -> listener@src/own.js second',
      'save@src/imported.js -> onSave@src/saves.js third',
      'saveAgain@src/imported.js -> onSave@src/saves.js fourth',
    ]);
  });

  it('pairs across files through an emitter a module exports and others import', async () => {
    const edges = await emitterEdges({
      'src/bus.js': "const { EventEmitter } = require('events');\nconst bus = new EventEmitter();\nmodule.exports = { bus };\n",
      'src/handlers.js': "const { bus } = require('./bus');\nfunction onSaved(doc) { return doc; }\nbus.on('saved', onSaved);\n",
      'src/service.js': "const { bus } = require('./bus');\nfunction save(doc) { bus.emit('saved', doc); return doc; }\n",
      'src/events.ts': "import { EventEmitter } from 'events';\nconst events = new EventEmitter();\nexport default events;\n",
      'src/audit.ts': "import events from './events';\nexport function record(x: unknown) { return x; }\nevents.on('changed', record);\n",
      'src/store.ts': "import events from './events';\nexport function update(x: unknown) { events.emit('changed', x); }\n",
      // Its own emitter, same event names: no edge into or out of it.
      'src/local.js': "const { EventEmitter } = require('events');\nconst own = new EventEmitter();\nfunction onLocal() {}\nown.on('saved', onLocal);\nown.on('changed', onLocal);\n",
    });
    expect(edges.map(hop)).toEqual([
      'save@src/service.js -> onSaved@src/handlers.js',
      'update@src/store.ts -> record@src/audit.ts',
    ]);
    expect(edges.map((e) => e.registeredAt)).toEqual(['src/handlers.js:3', 'src/audit.ts:3']);
  });

  it('knows an imported emitter by where it is declared, through a barrel, a namespace and its class', async () => {
    const edges = await emitterEdges({
      'package.json': '{ "name": "app", "type": "module" }',
      'src/bus.ts': [
        "import { EventEmitter } from 'node:events';",
        "export class Bus extends EventEmitter { fire() { this.emit('tick'); } }",
        'export const bus = new Bus();',
        'export const other = new Bus();',
        '',
      ].join('\n'),
      'src/index.ts': "export { bus, other as spare } from './bus';\n",
      'src/star.ts': "export * from './index';\n",
      'src/again.ts': "import { bus } from './bus';\nexport { bus };\n",
      'src/tick.ts': "import { bus } from './bus';\nfunction onTick() {}\nexport function listen() { bus.on('tick', onTick); }\n",
      'src/emit.ts': "import { bus } from './bus';\nexport function save() { bus.emit('saved'); }\n",
      'src/barrel.ts': "import { bus } from './star';\nfunction onSaved() {}\nexport function a() { bus.on('saved', onSaved); }\n",
      'src/ns.ts': "import * as events from './index';\nfunction onSavedToo() {}\nexport function b() { events.bus.on('saved', onSavedToo); }\n",
      'src/through.ts': "import { bus } from './again';\nfunction onSavedLast() {}\nexport function c() { bus.on('saved', onSavedLast); }\n",
      // Another object of the same class is another channel.
      'src/spare.ts': "import { spare } from './index';\nfunction onSpare() {}\nexport function d() { spare.on('saved', onSpare); }\n",
    });
    expect(edges.map(hop).sort()).toEqual([
      'fire@src/bus.ts -> onTick@src/tick.ts',
      'save@src/emit.ts -> onSaved@src/barrel.ts',
      'save@src/emit.ts -> onSavedLast@src/through.ts',
      'save@src/emit.ts -> onSavedToo@src/ns.ts',
    ]);
  });

  it('knows it through a default with no name, another name, a whole required module and an exported namespace', async () => {
    const klass = (name: string, event: string): string => `import { EventEmitter } from 'node:events';\nexport class ${name} extends EventEmitter { fire() { this.emit('${event}'); } }\n`;
    const listen = (from: string, path: string, event: string, handler: string): string => `${from}\nfunction ${handler}() {}\nexport function listen() { ${path}.on('${event}', ${handler}); }\n`;
    const edges = await emitterEdges({
      'package.json': '{ "name": "app" }',
      // `export default new Bus()`, imported directly and through a barrel; another module's is another object.
      'src/default.ts': `${klass('Bus', 'tick')}export default new Bus();\n`,
      'src/second.ts': "import { Bus } from './default';\nexport default new Bus();\n",
      'src/barrel.ts': "export { default as bus } from './default';\n",
      'src/a.ts': listen("import bus from './default';", 'bus', 'tick', 'onTick'),
      'src/b.ts': listen("import { bus } from './barrel';", 'bus', 'tick', 'onTickToo'),
      'src/send.ts': "import bus from './default';\nexport function send() { bus.emit('sent'); }\n",
      'src/c.ts': listen("import { bus } from './barrel';", 'bus', 'sent', 'onSent'),
      'src/d.ts': listen("import second from './second';", 'second', 'sent', 'onOther'),
      // Exported under a constant of its own.
      'src/alias.ts': "import realBus from './default';\nexport const renamed = realBus;\n",
      'src/e.ts': listen("import { renamed } from './alias';", 'renamed', 'sent', 'onAlias'),
      // `export * as events`, and a namespace imported and exported again.
      'src/named.ts': "import { Bus } from './default';\nexport const main = new Bus();\nexport const spare = new Bus();\nexport function ring() { main.emit('rung'); }\n",
      'src/spaces.ts': "import * as again from './named';\nexport * as events from './named';\nexport { again };\n",
      'src/f.ts': listen("import { events } from './spaces';", 'events.main', 'rung', 'onSpace'),
      'src/g.ts': listen("import { again } from './spaces';", 'again.main', 'rung', 'onAgain'),
      'src/h.ts': listen("import { events } from './spaces';", 'events.spare', 'rung', 'onSpare'),
      // `module.exports = require('./bus')`.
      'cjs/bus.js': "const { EventEmitter } = require('events');\nconst bus = new EventEmitter();\nconst other = new EventEmitter();\nmodule.exports = { bus, other };\n",
      'cjs/index.js': "module.exports = require('./bus');\n",
      // The module itself, and a member taken from it and handed on.
      'cjs/member.js': "const bus = require('./bus').bus;\nmodule.exports = { bus };\n",
      'cjs/on-member.js': "const { bus } = require('./member');\nfunction onMember() {}\nfunction listen() { bus.on('saved', onMember); }\nmodule.exports = listen;\n",
      'cjs/on-whole.js': "const direct = require('./bus');\nconst through = require('./index');\nfunction onDirect() {}\nfunction onThrough() {}\nfunction onDirectOther() {}\n" +
        "function listen() { direct.bus.on('saved', onDirect); through.bus.on('saved', onThrough); through.other.on('saved', onDirectOther); }\nmodule.exports = listen;\n",
      'cjs/save.js': "const { bus } = require('./bus');\nfunction save() { bus.emit('saved'); }\nmodule.exports = save;\n",
      'cjs/on.js': "const { bus, other } = require('./index');\nfunction onSaved() {}\nfunction onSavedOther() {}\nfunction listen() { bus.on('saved', onSaved); other.on('saved', onSavedOther); }\nmodule.exports = listen;\n",
    });
    expect(edges.map((e) => `${e.event}: ${e.from} -> ${e.to}`).sort()).toEqual([
      'rung: ring -> onAgain', 'rung: ring -> onSpace',
      'saved: save -> onDirect', 'saved: save -> onMember', 'saved: save -> onSaved', 'saved: save -> onThrough',
      'sent: send -> onAlias', 'sent: send -> onSent', 'tick: fire -> onTick', 'tick: fire -> onTickToo',
    ]);
  });

  it("links a class's emit to listeners on its instances and its subclasses, not to another class's", async () => {
    const edges = await emitterEdges({
      'lib/receiver.js': [
        "const EventEmitter = require('events');",
        'class Receiver extends EventEmitter {',
        "  dataMessage(data) { this.emit('message', data); }",
        '}',
        'module.exports = Receiver;',
      ].join('\n'),
      'lib/sender.js': [
        "const EventEmitter = require('events');",
        'class Sender extends EventEmitter {',
        "  flush() { this.emit('message', 'sent'); }",
        '}',
        'module.exports = Sender;',
      ].join('\n'),
      'lib/socket.js': [
        "const Receiver = require('./receiver');",
        'function onMessage(data) { return data; }',
        'function setSocket() {',
        '  const receiver = new Receiver();',
        "  receiver.on('message', onMessage);",
        '}',
        'module.exports = { setSocket };',
      ].join('\n'),
      'lib/ticker.ts': [
        "import { EventEmitter } from 'events';",
        'export class Ticker extends EventEmitter {',
        "  fire() { this.emit('tick'); }",
        '}',
        'export class Clock extends Ticker {',
        "  constructor() { super(); this.on('tick', this.onTick); }",
        '  onTick() { return 1; }',
        '}',
      ].join('\n'),
      'lib/watch.ts': [
        "import { Ticker } from './ticker';",
        'export function onTock() { return 2; }',
        "export function watch(ticker: Ticker) { ticker.on('tock', onTock); }",
        "export class Pendulum extends Ticker { swing() { this.emit('tock'); } }",
      ].join('\n'),
    });
    expect(edges.map(hop)).toEqual([
      'dataMessage@lib/receiver.js -> onMessage@lib/socket.js',
      'fire@lib/ticker.ts -> onTick@lib/ticker.ts',
      'swing@lib/watch.ts -> onTock@lib/watch.ts',
    ]);
  });

  it('reads a field by its declared type, a parameter by its JSDoc, and a class through the index that hands it on', async () => {
    const edges = await emitterEdges({
      'src/transport.ts': [
        "import { EventEmitter } from 'events';",
        'export class Transport extends EventEmitter {',
        "  onPacket(packet: unknown) { this.emit('packet', packet); }",
        '}',
        "export class Polling extends Transport { write() { this.emit('drain'); } }",
      ].join('\n'),
      'src/socket.ts': [
        "import { Transport } from './transport';",
        'export class Socket {',
        '  public transport: Transport;',
        '  constructor(transport: Transport) {',
        '    this.transport = transport;',
        "    this.transport.on('drain', this.onDrain);",
        '    const onPacket = this.onPacket.bind(this);',
        "    this.transport.on('packet', onPacket);",
        '  }',
        '  onDrain() { return 1; }',
        '  onPacket(packet: unknown) { return packet; }',
        '}',
      ].join('\n'),
      // Another class that emits the same events on itself: never the transport.
      'src/stream.js': [
        "const EventEmitter = require('events');",
        'class Stream extends EventEmitter { flush() { this.emit(\'drain\'); } }',
        '/**',
        ' * @param {Stream} stream The stream.',
        ' */',
        'function pipe(stream) {',
        "  stream.on('packet', onStreamPacket);",
        '}',
        'function onStreamPacket() {}',
        'module.exports = { Stream, pipe };',
      ].join('\n'),
      'index.js': "module.exports = { Stream: require('./src/stream').Stream };\n",
      'test/stream.test.js': [
        "const { Stream } = require('..');",
        'function onTestDrain() {}',
        'function run() {',
        '  const stream = new Stream();',
        "  stream.on('drain', onTestDrain);",
        '}',
        'module.exports = { run };',
      ].join('\n'),
    });
    expect(edges.map(hop).sort()).toEqual([
      'flush@src/stream.js -> onTestDrain@test/stream.test.js',
      'onPacket@src/transport.ts -> onPacket@src/socket.ts',
      'write@src/transport.ts -> onDrain@src/socket.ts',
    ]);
  });

  it('keeps receivers the code ties to nothing inside their own file', async () => {
    const edges = await emitterEdges({
      // express's shape: the app passed in emits, `this` listens.
      'lib/application.js': [
        'var app = exports = module.exports = {};',
        'app.init = function init() {',
        "  this.on('mount', function onmount(parent) { return parent; });",
        '};',
        'app.use = function use(fn) {',
        "  fn.emit('mount', this);",
        '};',
      ].join('\n'),
      'lib/other.js': [
        'function onOtherMount(parent) { return parent; }',
        "function boot(x) { x.on('mount', onOtherMount); }",
        'module.exports = { boot };',
      ].join('\n'),
    });
    expect(edges.map(hop)).toEqual(['use@lib/application.js -> onmount@lib/application.js']);
    expect(edges[0]!.line).toBe(6);
  });

  it('never takes a handler from another file the registering file does not import', async () => {
    const edges = await emitterEdges({
      'lib/extension.js': 'function push(list, item) { list.push(item); }\nmodule.exports = { push };\n',
      'lib/receiver.js': [
        "const EventEmitter = require('events');",
        'class Receiver extends EventEmitter {',
        "  dataMessage(data) { this.emit('message', data); }",
        '}',
        'module.exports = Receiver;',
      ].join('\n'),
      'test/receiver.test.js': [
        "const Receiver = require('../lib/receiver');",
        'function run(results) {',
        '  const receiver = new Receiver();',
        '  const push = results.push.bind(results);',
        "  receiver.on('message', push);",
        '}',
        'module.exports = { run };',
      ].join('\n'),
    });
    expect(edges).toEqual([]);
  });
});

/**
 * A script on one line (#3501). Every function of the file is around every
 * call on it, so the pass does for the line, once, what it does for each
 * registration in ordinary code. What it decides is unchanged: these are the
 * answers it gave before, when a 0.4 MB bundle took it 37 seconds.
 */
describe('EventEmitter synthesis on a script minified to one line (#3501)', () => {
  /** Enough functions on the line that what is around it is read once, not for each registration. */
  const filler = Array.from({ length: 90 }, (_, i) => `function pad${i}(t){return t+${i}}`).join('');

  it('resolves a handler the file imports, declares, or binds, among a hundred functions on its line', async () => {
    const edges = await emitterEdges({
      'src/handlers.js': 'export function onSaved(doc) { return doc; }\nexport function onGone(doc) { return doc; }\n',
      'src/bundle.js': [
        'import{onSaved,onGone}from"./handlers";',
        filler,
        'function onMoved(t){return t}',
        'function wire(bus){bus.on("saved",onSaved);bus.on("moved",onMoved);bus.on("gone",onGone);bus.on("saved",onSaved)}',
        'function fire(bus){bus.emit("saved",1);bus.emit("moved",2);bus.emit("gone",3)}',
      ].join(''),
    });
    expect(edges.map((e) => `${e.event}: ${e.to}@${e.toFile}`).sort()).toEqual([
      'gone: onGone@src/handlers.js',
      'moved: onMoved@src/bundle.js',
      'saved: onSaved@src/handlers.js',
    ]);
    // One line: each link is from the function that line is read as being in, registered on it.
    expect(new Set(edges.map((e) => `${e.fromFile}:${e.line} ${e.registeredAt}`))).toEqual(new Set(['src/bundle.js:1 src/bundle.js:1']));
  });

  it('takes no handler from an inline function that has no name, or from a word that is none', async () => {
    const edges = await emitterEdges({
      'src/bundle.js': [
        filler,
        'function wire(bus){bus.on("saved",function(doc){return doc});bus.on("moved",function (doc){return doc});bus.on("gone",null);bus.on("lost",new Listener())}',
        'function fire(bus){bus.emit("saved",1);bus.emit("moved",2);bus.emit("gone",3);bus.emit("lost",4)}',
      ].join(''),
    });
    expect(edges).toEqual([]);
  });

  it('still takes a method of this whose name is such a word, and an inline function by its name', async () => {
    const edges = await emitterEdges({
      'lib/ticker.ts': [
        "import { EventEmitter } from 'events';",
        'export class Ticker extends EventEmitter {',
        "  fire() { this.emit('tick'); }",
        '}',
        'export class Clock extends Ticker {',
        "  constructor() { super(); this.on('tick', this.delete); }",
        '  delete() { return 1; }',
        '}',
      ].join('\n'),
      'lib/application.js': [
        'var app = exports = module.exports = {};',
        'app.init = function init() {',
        "  this.on('mount', function onmount(parent) { return parent; });",
        '};',
        'app.use = function use(fn) {',
        "  fn.emit('mount', this);",
        '};',
      ].join('\n'),
    });
    expect(edges.map(hop)).toEqual([
      'use@lib/application.js -> onmount@lib/application.js',
      'fire@lib/ticker.ts -> delete@lib/ticker.ts',
    ]);
  });
});
