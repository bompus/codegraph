/**
 * A Laravel route written `[UserController::class, 'show']` (or
 * `UserController::class` for an invokable or resource controller) names the
 * class PHP resolves the written name to in the routes file: through its `use`
 * imports, `as` aliases, group uses (`use App\Http\Controllers\{Admin\X}`), a
 * namespace import (`use App\Http\Controllers\Admin;` with
 * `Admin\UserController::class`) or a leading `\` (#2975, #3292). The written
 * name used to be cut to its last segment, so an admin-area
 * `App\Http\Controllers\Admin\UserController` beside a top-level
 * `UserController` linked the top-level one, and an alias linked nothing. A
 * name the file doesn't import keeps the `app/Http/Controllers/<Name>.php`
 * convention.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

const controller = (ns: string, name: string, methods: string[]) => `<?php

namespace ${ns};

class ${name}
{
${methods.map((m) => `    public function ${m}($id = null) { return '${ns}'; }`).join('\n')}
}
`;

const routes = (head: string, body: string) => `<?php

${head}
use Illuminate\\Support\\Facades\\Route;

${body}
`;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-laravel-route-imports-'));
  const files: Record<string, string> = {
    'artisan': '#!/usr/bin/env php\n',
    'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
    'app/Http/Controllers/UserController.php': controller('App\\Http\\Controllers', 'UserController', ['show', 'index']),
    'app/Http/Controllers/Admin/UserController.php': controller('App\\Http\\Controllers\\Admin', 'UserController', ['show', 'index']),
    'app/Http/Controllers/ShowDashboard.php': controller('App\\Http\\Controllers', 'ShowDashboard', ['__invoke']),
    'app/Http/Controllers/Admin/ShowDashboard.php': controller('App\\Http\\Controllers\\Admin', 'ShowDashboard', ['__invoke']),
    // #2975: a plain use, and an alias.
    'routes/plain.php': routes('use App\\Http\\Controllers\\Admin\\UserController;',
      "Route::get('/plain/{id}', [UserController::class, 'show']);\nRoute::resource('plain-users', UserController::class);"),
    'routes/alias.php': routes('use App\\Http\\Controllers\\Admin\\UserController as AdminUsers;',
      "Route::get('/alias/{id}', [AdminUsers::class, 'show']);"),
    // #3292: a group use, a namespace use and a fully qualified name.
    'routes/group.php': routes('use App\\Http\\Controllers\\{Admin\\UserController, Admin\\ShowDashboard as Dashboard};',
      "Route::get('/group/{id}', [UserController::class, 'show']);\nRoute::get('/group-dashboard', Dashboard::class);"),
    'routes/nsuse.php': routes('use App\\Http\\Controllers\\Admin;',
      "Route::get('/nsuse/{id}', [Admin\\UserController::class, 'show']);"),
    'routes/fq.php': routes('',
      "Route::get('/fq/{id}', [\\App\\Http\\Controllers\\Admin\\UserController::class, 'show']);\nRoute::resource('fq-users', \\App\\Http\\Controllers\\Admin\\UserController::class);"),
    // A comma list of uses.
    'routes/listed.php': `<?php

use App\\Http\\Controllers\\Admin\\UserController, Illuminate\\Support\\Facades\\Route;

Route::get('/listed/{id}', [UserController::class, 'index']);
`,
    // The fork's own cases: a class from outside the project, another letter case,
    // a function of the name beside it, a class outside any controllers folder.
    'routes/outside.php': routes('use Vendor\\Package\\UserController;',
      "Route::get('/outside/{id}', [UserController::class, 'show']);"),
    'routes/case.php': routes('use app\\http\\controllers\\admin\\usercontroller;\nuse function Other\\UserController;',
      "Route::get('/case/{id}', [UserController::class, 'show']);"),
    'routes/invokable-case.php': routes('use app\\http\\controllers\\admin\\showdashboard;',
      "Route::get('/invokable-case', ShowDashboard::class);\nRoute::get('/invokable-fq', \\app\\http\\controllers\\admin\\ShowDashboard::class);\nRoute::resource('case-users', \\app\\http\\controllers\\admin\\usercontroller::class);"),
    // Outside the project, though its path under the controllers folder exists.
    'routes/outside-path.php': routes('use Admin\\UserController;',
      "Route::get('/outside-path/{id}', [UserController::class, 'show']);\nRoute::get('/outside-fq/{id}', [\\Admin\\UserController::class, 'show']);"),
    // A braced namespace, which the index leaves out of the class's qualified name.
    'app/Http/Controllers/Braced/ReportController.php':
      '<?php\nnamespace App\\Http\\Controllers\\Braced {\n  class ReportController { public function show($id) { return 1; } }\n}\n',
    'routes/braced.php': routes('use App\\Http\\Controllers\\Braced\\ReportController;\nuse Vendor\\ReportController as VendorReports;',
      "Route::get('/braced/{id}', [ReportController::class, 'show']);\nRoute::get('/vendor-reports/{id}', [VendorReports::class, 'show']);"),
    'src/Billing/odd-name.php': controller('Acme\\Billing', 'Invoices', ['show']),
    'src/Other/Invoices.php': controller('Acme\\Other', 'Invoices', ['show']),
    'routes/billing.php': routes('use Acme\\Billing\\Invoices;',
      "Route::get('/billing/{id}', [Invoices::class, 'show']);\nRoute::get('/billing-missing/{id}', [Invoices::class, 'gone']);"),
    // The top-level controller imported, and no import at all: the convention.
    'routes/top.php': routes('use App\\Http\\Controllers\\UserController;',
      "Route::get('/imported-top/{id}', [UserController::class, 'show']);"),
    'routes/web.php': routes('',
      "Route::get('/top/{id}', [UserController::class, 'show']);\nRoute::get('/rel/{id}', [Admin\\UserController::class, 'index']);\nRoute::get('/str/{id}', 'Admin\\UserController@show');"),
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const servedBy = (routeName: string) => {
  const route = cg.getNodesByKind('route').find((r) => r.name === routeName);
  expect(route, routeName).toBeDefined();
  return cg.getOutgoingEdgesFrom([route!.id]).map((e) => cg.getNode(e.target)!).map((n) => `${n.name} ${n.filePath}`);
};

const ADMIN = 'app/Http/Controllers/Admin/UserController.php';
const TOP = 'app/Http/Controllers/UserController.php';

describe('a Laravel route controller named through the routes file imports', () => {
  it('#2975: a plain use and an aliased use reach the class they import', () => {
    expect(servedBy('GET /plain/{id}')).toEqual([`show ${ADMIN}`]);
    expect(servedBy('GET /alias/{id}')).toEqual([`show ${ADMIN}`]);
  });

  it('#3292: a group use, a namespace use and a fully qualified name reach that class', () => {
    expect(servedBy('GET /group/{id}')).toEqual([`show ${ADMIN}`]);
    expect(servedBy('GET /nsuse/{id}')).toEqual([`show ${ADMIN}`]);
    expect(servedBy('GET /fq/{id}')).toEqual([`show ${ADMIN}`]);
    expect(servedBy('GET /listed/{id}')).toEqual([`index ${ADMIN}`]);
  });

  it('an invokable or resource controller named by its class reaches the imported class', () => {
    expect(servedBy('GET /group-dashboard')).toEqual(['ShowDashboard app/Http/Controllers/Admin/ShowDashboard.php']);
    expect(servedBy('resource:plain-users')).toEqual([`UserController ${ADMIN}`]);
    expect(servedBy('resource:fq-users')).toEqual([`UserController ${ADMIN}`]);
  });

  it('keeps the controllers-root convention for a name the file does not import', () => {
    expect(servedBy('GET /imported-top/{id}')).toEqual([`show ${TOP}`]);
    expect(servedBy('GET /top/{id}')).toEqual([`show ${TOP}`]);
    expect(servedBy('GET /rel/{id}')).toEqual([`index ${ADMIN}`]);
    expect(servedBy('GET /str/{id}')).toEqual([`show ${ADMIN}`]);
  });

  it('links the imported class alone, however it is spelled and wherever it sits', () => {
    expect(servedBy('GET /outside/{id}')).toEqual([]);
    expect(servedBy('GET /case/{id}')).toEqual([`show ${ADMIN}`]);
    expect(servedBy('GET /braced/{id}')).toEqual(['show app/Http/Controllers/Braced/ReportController.php']);
    expect(servedBy('GET /vendor-reports/{id}')).toEqual([]);
    expect(servedBy('GET /outside-path/{id}')).toEqual([]);
    expect(servedBy('GET /outside-fq/{id}')).toEqual([]);
    expect(servedBy('GET /invokable-case')).toEqual(['ShowDashboard app/Http/Controllers/Admin/ShowDashboard.php']);
    expect(servedBy('GET /invokable-fq')).toEqual(['ShowDashboard app/Http/Controllers/Admin/ShowDashboard.php']);
    expect(servedBy('GET /billing/{id}')).toEqual(['show src/Billing/odd-name.php']);
    expect(servedBy('GET /billing-missing/{id}')).toEqual([]);
  });
});
