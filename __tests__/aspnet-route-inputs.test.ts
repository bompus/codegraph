/**
 * ASP.NET attribute routes: the spellings an attribute can take, arguments
 * that are no literal, and what a base class in another file gives.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { aspnetResolver } from '../src/resolution/frameworks/csharp';

/** The routes of the actions `body` declares, on a controller with `head` above it. */
function routes(body: string, head = ''): string[] {
  const { nodes, references } = aspnetResolver.extract!('OrdersController.cs', `${head}\npublic class OrdersController : ControllerBase\n{\n${body}\n}\n`);
  return nodes.map((n) => `${n.name} -> ${references.find((r) => r.fromNodeId === n.id)?.referenceName}`);
}

describe('the attributes of an action', () => {
  it.each([
    ['its full class name', '[HttpGetAttribute("/x")] public IActionResult Get() => Ok();'],
    ['after another in its list', '[Produces("application/json"), HttpGet("x")] public IActionResult Get() => Ok();'],
    ['on a method with a qualified return type', '[HttpGet("x")] public Microsoft.AspNetCore.Mvc.IActionResult Get() => Ok();'],
    ['on one with a qualified generic', '[HttpGet("x")] public async Task<Microsoft.AspNetCore.Mvc.ActionResult<T>> Get() => Ok();'],
  ])('are read under %s, alone in the file', (_how, body) => {
    expect(routes(body)).toEqual(['GET /x -> Get']);
  });

  it('give no route for a template or a verb that is a constant', () => {
    expect(routes('[HttpGet] public IActionResult List() => Ok();', '[Route(template: ApiRoutes.Orders)]')).toEqual([]);
    expect(routes('[HttpGet(template: ApiRoutes.One)] public IActionResult One() => Ok();')).toEqual([]);
    expect(routes('[AcceptVerbs("GET", Route = ApiRoutes.One)] public IActionResult One() => Ok();')).toEqual([]);
    expect(routes('[AcceptVerbs(HttpMethods.Get, HttpMethods.Post)] [Route("ping")] public IActionResult Ping() => Ok();')).toEqual([]);
    expect(routes('[AcceptVerbs(HttpMethods.Get)] public IActionResult Ping() => Ok();')).toEqual([]);
    // The verb written out is known, and a [Route] beside no verb is every verb's.
    expect(routes('[AcceptVerbs("GET", HttpMethods.Post)] [Route("ping")] public IActionResult Ping() => Ok();')).toEqual(['GET /ping -> Ping']);
    expect(routes('[Route(template: "ping")] public IActionResult Ping() => Ok();')).toEqual(['ANY /ping -> Ping']);
  });
});

describe('a file that starts with a byte order mark', () => {
  it.each([
    ['an attribute', '\uFEFF[Route("api/[controller]")]'],
    ['a directive', '\uFEFF#region Api\n[Route("api/[controller]")]'],
  ])('has the routes of the same file without it, before %s', (_what, head) => {
    const { nodes } = aspnetResolver.extract!('OrdersController.cs', `${head}\npublic class OrdersController : ControllerBase\n{\n[HttpGet] public IActionResult Get() => Ok();\n}\n`);
    expect(nodes.map((n) => n.name)).toEqual(['GET /api/Orders']);
  });
});

describe('a controller whose base class is in another file', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const write = (files: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), content);
  };
  const index = async (files: Record<string, string>): Promise<void> => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-aspnet-inputs-'));
    write({ 'Program.cs': 'var app = WebApplication.CreateBuilder(args).Build();\napp.MapControllers();\n', ...files });
    cg = await CodeGraph.init(root, { index: true });
  };
  const names = (): string[] => cg!.getNodesByKind('route').map((n) => n.name).sort();

  it('keeps its area, its own or the nearest its bases declare', async () => {
    await index({
      'Base.cs': '[Route("[area]/[controller]")]\npublic class ApiBase : ControllerBase { }\n',
      'ShopBase.cs': '[Area("Shop")]\npublic class ShopBase : ApiBase { }\n',
      'Users.cs': '[Area("Admin")]\npublic class UsersController : ApiBase { [HttpGet("{id}")] public IActionResult Get() => Ok(); }\n',
      'Carts.cs': 'public class CartsController : ShopBase { [HttpGet] public IActionResult Get() => Ok(); }\n',
      'Local.cs': '[Area("Local")]\npublic class LocalBase : ApiBase { }\npublic class ItemsController : LocalBase { [HttpGet] public IActionResult Get() => Ok(); }\n',
    });
    expect(names()).toEqual(['GET /Admin/Users/{id}', 'GET /Local/Items', 'GET /Shop/Carts']);
  });

  it('takes its template whatever its actions and verbs are called', async () => {
    await index({
      'Base.cs': '[Route("[controller]")]\npublic class ApiBase : ControllerBase { }\n',
      'Items.cs': 'public class ItemsController : ApiBase\n{\n  [ActionName("list-all")] [HttpGet("[action]")] public IActionResult All() => Ok();\n  [AcceptVerbs("M-SEARCH")] public IActionResult Search() => Ok();\n}\n',
    });
    expect(names()).toEqual(['GET /Items/list-all', 'M-SEARCH /Items']);
  });

  it('loses the template with the base, and gets it back, on a sync', async () => {
    const base = 'public class ApiBase : ControllerBase { }\n';
    await index({
      'Base.cs': `[Route("[controller]")]\n${base}`,
      'Items.cs': 'public class ItemsController : ApiBase { [HttpGet("all")] public IActionResult All() => Ok(); }\n',
    });
    expect(names()).toEqual(['GET /Items/all']);

    write({ 'Base.cs': base });
    await cg!.sync();
    expect(names()).toEqual(['GET /all']);

    write({ 'Base.cs': `[Route("v2/[controller]")]\n${base}` });
    await cg!.sync();
    expect(names()).toEqual(['GET /v2/Items/all']);
  });

  it('takes the template however many bases up it is, and whichever controller is read first', async () => {
    const chain = ['Mid', 'L1', 'L2', 'L3', 'L4', 'GrandBase'];
    const bases = Object.fromEntries(chain.slice(0, -1).map((name, i) => [`${name}.cs`, `public class ${name} : ${chain[i + 1]} { }\n`]));
    await index({
      ...bases,
      'GrandBase.cs': '[Route("[controller]")]\npublic class GrandBase : ControllerBase { }\n',
      'AController.cs': 'public class AController : Mid { [HttpGet("x")] public IActionResult Get() => Ok(); }\n',
      'ZController.cs': 'public class ZController : L4 { [HttpGet("x")] public IActionResult Get() => Ok(); }\n',
    });
    expect(names()).toEqual(['GET /A/x', 'GET /Z/x']);
  });

  it('ends at classes that name each other as bases, and still reads the one beside them', async () => {
    await index({
      'One.cs': 'namespace N1;\npublic class One : Two { }\n',
      'Two.cs': 'namespace N1;\npublic class Two : One { }\n',
      'Two2.cs': 'namespace N2;\n[Route("two/[controller]")]\npublic class Two : ControllerBase { }\n',
      'AController.cs': 'public class AController : One { [HttpGet("x")] public IActionResult Get() => Ok(); }\n',
      'BController.cs': 'public class BController : Two { [HttpGet("x")] public IActionResult Get() => Ok(); }\n',
    });
    expect(names()).toEqual(['GET /two/A/x', 'GET /two/B/x']);
  });

  it.each([['A', 'Z'], ['Z', 'A']])('gives a controller the same route whichever file is read first (%s derives from Y, %s from X)', async (fromY, fromX) => {
    // Two pairs of namesakes that name each other as bases.
    await index({
      'X1.cs': 'namespace N1;\npublic class X : Y { }\n',
      'X2.cs': 'namespace N2;\n[Route("[area]/t")]\npublic class X { }\n',
      'Y1.cs': 'namespace N1;\npublic class Y : X { }\n',
      'Y2.cs': 'namespace N2;\n[Area("A")]\npublic class Y { }\n',
      [`${fromY}Controller.cs`]: `public class ${fromY}Controller : Y { [HttpGet("y")] public IActionResult Get() => Ok(); }\n`,
      [`${fromX}Controller.cs`]: `public class ${fromX}Controller : X { [HttpGet("x")] public IActionResult Get() => Ok(); }\n`,
    });
    expect(names()).toEqual(['GET /A/t/x', 'GET /A/t/y']);
  });

  it('reads an area and a template from the two halves of a partial base', async () => {
    await index({
      'Base.Area.cs': '[Area("Admin")]\npublic partial class ApiBase : ControllerBase { }\n',
      'Base.Area2.cs': '[Route("[area]/[controller]")]\npublic partial class ApiBase { }\n',
      'Base2.A.cs': '[Route("[area]/[controller]")]\npublic partial class OtherBase : ControllerBase { }\n',
      'Base2.B.cs': '[Area("Shop")]\npublic partial class OtherBase { }\n',
      'AController.cs': 'public class AController : ApiBase { [HttpGet] public IActionResult Get() => Ok(); }\n',
      'BController.cs': 'public class BController : OtherBase { [HttpGet] public IActionResult Get() => Ok(); }\n',
    });
    expect(names()).toEqual(['GET /Admin/A', 'GET /Shop/B']);
  });

  it.each([['A.Part.cs', 'Z.Part.cs'], ['Z.Part.cs', 'A.Part.cs']])("reads all of a partial base before that base's own (%s has the template, %s the area)", async (template, area) => {
    await index({
      'AreaBase.cs': '[Area("BaseArea")]\npublic class AreaBase : ControllerBase { }\n',
      [template]: '[Route("[area]/[controller]")]\npublic partial class ApiBase : AreaBase { }\n',
      [area]: '[Area("OwnArea")]\npublic partial class ApiBase { }\n',
      'CController.cs': 'public class CController : ApiBase { [HttpGet] public IActionResult Get() => Ok(); }\n',
    });
    expect(names()).toEqual(['GET /OwnArea/C']);
  });

  it('fills its own template with an area a base declares', async () => {
    await index({
      'Base.cs': '[Area("Admin")]\n[Route("unused")]\npublic class ApiBase : ControllerBase { }\n',
      'Users.cs': '[Route("[area]/[controller]")]\npublic class UsersController : ApiBase { [HttpGet("{id}")] public IActionResult Get() => Ok(); }\n',
      'Items.cs': '[Route("items")]\npublic class ItemsController : ApiBase { [HttpGet] public IActionResult Get() => Ok(); [HttpGet("/[area]/all")] public IActionResult All() => Ok(); }\n',
    });
    expect(names()).toEqual(['GET /Admin/Users/{id}', 'GET /Admin/all', 'GET /items']);
  });

  it('takes nothing from above an area or a template that is a constant', async () => {
    await index({
      'Top.cs': '[Area("Shop")]\n[Route("top/[controller]")]\npublic class TopBase : ControllerBase { }\n',
      'Mid.cs': '[Route(ApiRoutes.V2)]\npublic class MidBase : TopBase { }\n',
      'Items.cs': 'public class ItemsController : MidBase { [HttpGet("all")] public IActionResult Get() => Ok(); }\n',
      'MidArea.cs': '[Area(Areas.Mid)]\npublic class AreaBase : TopBase { }\n',
      'Carts.cs': '[Route("[area]/carts")]\npublic class CartsController : AreaBase { [HttpGet] public IActionResult Get() => Ok(); }\n',
      'Users.cs': '[Area(Areas.Admin)]\n[Route("[area]/users")]\npublic class UsersController : LocalBase { [HttpGet] public IActionResult Get() => Ok(); }\n[Area("Local")]\npublic class LocalBase : TopBase { }\n',
    });
    expect(names()).toEqual(['GET /[area]/carts', 'GET /[area]/users', 'GET /all']);
  });
});
