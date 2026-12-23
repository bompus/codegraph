/**
 * A PHP variable named after a class is guessed to hold one, by its name. A
 * name the file's `use` imports means that class there, so a namesake with
 * another fully qualified name is none: Drupal's `$url` under `use
 * Drupal\Core\Url;` (a class outside a sparse checkout) is no views field
 * plugin `Url`, and so reaches no `HandlerBase::access` three classes up. Nor
 * does a variable named after the class around the call take what that class
 * inherits, as `$this` would: `$view` inside the views area plugin `View`
 * holds the `ViewExecutable` it was handed.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  'core/lib/Drupal/Core/Entity/EntityBase.php': `<?php
namespace Drupal\\Core\\Entity;

abstract class EntityBase
{
    public function access($operation) { return TRUE; }
}
`,
  'core/modules/views/src/Plugin/views/HandlerBase.php': `<?php
namespace Drupal\\views\\Plugin\\views;

abstract class HandlerBase
{
    public function access($account) { return TRUE; }
}
`,
  'core/modules/views/src/Plugin/views/field/FieldPluginBase.php': `<?php
namespace Drupal\\views\\Plugin\\views\\field;

use Drupal\\views\\Plugin\\views\\HandlerBase;

abstract class FieldPluginBase extends HandlerBase
{
    public function label() { return 'x'; }
}
`,
  'core/modules/views/src/Plugin/views/field/Url.php': `<?php
namespace Drupal\\views\\Plugin\\views\\field;

class Url extends FieldPluginBase
{
    public function render($values) { return $values; }
}
`,
  'core/modules/node/src/Hook/NodeRequirements.php': `<?php
namespace Drupal\\node\\Hook;

use Drupal\\Core\\Url;
use function Drupal\\node\\helper;

class NodeRequirements
{
    public function runtime()
    {
        $url = Url::fromRoute('system.status');
        if ($url->access()) {
            return 1;
        }
        return 0;
    }
}
`,
  'core/modules/views/src/Plugin/views/field/LinkBase.php': `<?php
namespace Drupal\\views\\Plugin\\views\\field;

use Drupal\\views\\Plugin\\views\\field\\Url as UrlField;
use function Drupal\\views\\url;

class LinkBase
{
    public function check()
    {
        $url = $this->makeUrl();
        return $url->access(1);
    }
}
`,
  'core/modules/views/src/ViewExecutable.php': `<?php
namespace Drupal\\views;

class ViewExecutable
{
    public function access($displays = NULL) { return TRUE; }
}
`,
  'core/modules/views/src/Plugin/views/area/AreaPluginBase.php': `<?php
namespace Drupal\\views\\Plugin\\views\\area;

use Drupal\\views\\Plugin\\views\\HandlerBase;

abstract class AreaPluginBase extends HandlerBase
{
}
`,
  'core/modules/views/src/Plugin/views/area/View.php': `<?php
namespace Drupal\\views\\Plugin\\views\\area;

class View extends AreaPluginBase
{
    protected $viewStorage;

    public function render($empty = FALSE)
    {
        $view = $this->viewStorage->load('x')->getExecutable();
        if (empty($view) || !$view->access(1)) {
            return [];
        }
        return [];
    }

    public function own()
    {
        return $this->access(1);
    }
}
`,
  'src/Support/Facades/Facade.php': `<?php
namespace Illuminate\\Support\\Facades;

abstract class Facade
{
}
`,
  'src/Support/Facades/Validator.php': `<?php
namespace Illuminate\\Support\\Facades;

class Validator extends Facade
{
    protected static function getFacadeAccessor() { return 'validator'; }
}
`,
  'src/Validation/Validator.php': `<?php
namespace Illuminate\\Validation;

class Validator
{
    public function fails() { return false; }
}
`,
  'src/Validation/Rules/Email.php': `<?php
namespace Illuminate\\Validation\\Rules;

use Illuminate\\Support\\Facades\\Validator;

class Email
{
    public function passes($value)
    {
        $validator = Validator::make(['value' => $value]);
        return ! $validator->fails();
    }
}
`,
  'src/Database/Model.php': `<?php
namespace Illuminate\\Database\\Eloquent;

abstract class Model
{
    public function fill(array $attributes) { return $this; }

    public function replicate()
    {
        $model = $this->newInstance();
        return $model->fill([]);
    }
}
`,
};

/** Each way a file can import `App\Net\Socket`, with `Other\Socket` beside it (the fork's own cases). */
const SPELLINGS: Record<string, string> = {
  Plain: 'use App\\Net\\Socket;',
  Rooted: 'use \\App\\Net\\Socket;',
  LetterCase: 'use app\\net\\socket;',
  Group: 'use App\\Net\\{Socket};',
  MixedGroup: 'use App\\Net\\{function open, Socket, const X};',
  List: 'use App\\Net\\Missing, App\\Net\\Socket;',
  OverLines: 'use\n    App\\Net\\Socket;',
  BesideFunction: 'use App\\Net\\Socket;\nuse function Other\\socket;',
  BesideFunctionGroup: 'use App\\Net\\Socket;\nuse function Other\\{socket, open};',
  Outside: 'use Vendor\\Socket;',
};
FILES['spell/odd-name.inc.php'] = '<?php\nnamespace App\\Net;\n\nclass Socket\n{\n    public function open() { return 1; }\n}\n';
FILES['spell/Socket.php'] = '<?php\nnamespace Other;\n\nclass Socket\n{\n    public function open() { return 2; }\n}\n';
for (const [name, uses] of Object.entries(SPELLINGS)) {
  FILES[`spell/use${name}.php`] = `<?php\nnamespace Spell;\n\n${uses}\n\nclass ${name}\n{\n    public function run($socket)\n    {\n        return $socket->open();\n    }\n}\n`;
}

/** One caller each: its imports, its body, what `ref` in it reaches. */
const CALLS: Record<string, { uses: string; ns?: string; body: string; ref: string; reaches: string[] }> = {
  // The one method of the name is inherited by the namesake.
  OutsideInherited: { uses: 'use Vendor\\Gadget;', body: '$gadget->renderAccess()', ref: 'gadget.renderAccess', reaches: [] },
  OutsideStatic: { uses: 'use Vendor\\Gadget;', body: 'Gadget::make()', ref: 'Gadget.make', reaches: [] },
  // An import wins over a class of the caller's own namespace.
  OutsideStaticOwnNamespace: { uses: 'use Vendor\\Gadget;', ns: 'Shop', body: 'Gadget::make()', ref: 'Gadget.make', reaches: [] },
  ImportedStatic: { uses: 'use Tools\\Gadget;', ns: 'Shop', body: 'Gadget::make()', ref: 'Gadget.make', reaches: ['Tools::Gadget::make'] },
  OwnNamespaceStatic: { uses: '', ns: 'Shop', body: 'Gadget::make()', ref: 'Gadget.make', reaches: ['Shop::Gadget::make'] },
};
FILES['shop/Gadget.php'] = '<?php\nnamespace Shop;\n\nabstract class GadgetBase\n{\n    public function renderAccess() { return 1; }\n}\n\nclass Gadget extends GadgetBase\n{\n    public static function make() { return 1; }\n}\n';
FILES['tools/Gadget.php'] = '<?php\nnamespace Tools;\n\nclass Gadget\n{\n    public static function make() { return 2; }\n}\n';
// What a parent takes from a trait is inherited too; what the class takes itself is its own.
FILES['panel/Panel.php'] = '<?php\nnamespace Panels;\n\ntrait Shown\n{\n    public function shown() { return 1; }\n}\n\ntrait Sized\n{\n    public function sized() { return 1; }\n}\n\nabstract class PanelBase\n{\n    use Shown;\n}\n\nclass Panel extends PanelBase\n{\n    use Sized;\n\n    public function a() { $panel = $this->next(); return $panel->shown(); }\n\n    public function b() { $panel = $this->next(); return $panel->sized(); }\n}\n';
FILES['panel/PanelExecutable.php'] = '<?php\nnamespace Panels\\Run;\n\nclass PanelExecutable\n{\n    public function shown() { return 2; }\n}\n';
for (const [name, c] of Object.entries(CALLS)) {
  FILES[`calls/${name}.php`] = `<?php\nnamespace ${c.ns ?? 'Calls'};\n\n${c.uses}\n\nclass ${name}\n{\n    public function run($gadget)\n    {\n        return ${c.body};\n    }\n}\n`;
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-php-namesakes-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The qualified names `calls` edges from `caller` reach for `ref`. */
function callees(caller: string, ref: string): string[] {
  const db = (cg as unknown as { db: { getDb(): { prepare(sql: string): { all(...a: unknown[]): Array<{ q: string; m: string | null }> } } } }).db;
  return db.getDb().prepare(`
    SELECT t.qualified_name q, e.metadata m FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND s.qualified_name = ?`).all(caller)
    .filter((r) => JSON.parse(r.m ?? '{}').refName === ref)
    .map((r) => r.q);
}

describe('a PHP variable named after a class', () => {
  it('is the class its file imports, not a namesake the index holds', () => {
    expect(callees('Drupal\\node\\Hook::NodeRequirements::runtime', 'url.access')).toEqual([]);
  });

  it('is what a Laravel facade the file imports hands out, not the facade', () => {
    expect(callees('Illuminate\\Validation\\Rules::Email::passes', 'validator.fails')).toEqual(['Illuminate\\Validation::Validator::fails']);
  });

  it('is still the one class of the name when the file imports none of it', () => {
    // `Url as UrlField` gives the name `UrlField`, and `use function` names no class.
    expect(callees('Drupal\\views\\Plugin\\views\\field::LinkBase::check', 'url.access')).toEqual(['Drupal\\views\\Plugin\\views::HandlerBase::access']);
  });

  it('inside the class it is named after, reaches what that class declares, not what it inherits', () => {
    expect(callees('Drupal\\views\\Plugin\\views\\area::View::render', 'view.access')).toEqual(['Drupal\\views::ViewExecutable::access']);
    expect(callees('Drupal\\views\\Plugin\\views\\area::View::own', 'access')).toEqual(['Drupal\\views\\Plugin\\views::HandlerBase::access']);
    expect(callees('Illuminate\\Database\\Eloquent::Model::replicate', 'model.fill')).toEqual(['Illuminate\\Database\\Eloquent::Model::fill']);
  });

  it.each(Object.keys(SPELLINGS))('is the imported class however the import spells it: %s', (name) => {
    expect(callees(`Spell::${name}::run`, 'socket.open')).toEqual(name === 'Outside' ? [] : ['App\\Net::Socket::open']);
  });

  it.each(Object.keys(CALLS))('and so does a written class name: %s', (name) => {
    const c = CALLS[name]!;
    expect(callees(`${c.ns ?? 'Calls'}::${name}::run`, c.ref)).toEqual(c.reaches);
  });

  it('inside that class, takes its own traits\' methods, not those a parent took from one', () => {
    expect(callees('Panels::Panel::a', 'panel.shown')).toEqual(['Panels\\Run::PanelExecutable::shown']);
    expect(callees('Panels::Panel::b', 'panel.sized')).toEqual(['Panels::Sized::sized']);
  });
});
