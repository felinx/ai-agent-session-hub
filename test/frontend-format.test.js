import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, renderMarkdown, formatMaybeJson } from '../web/format.js';

test('escapeHtml escapes tags and quotes', () => {
  assert.equal(
    escapeHtml('<img src=x onerror="alert(1)">'),
    '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'
  );
});

test('renderMarkdown escapes raw HTML and does not produce executable tags', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)>');
  assert.equal(html.includes('<img'), false);
  assert.match(html, /&lt;img/);
});

test('renderMarkdown renders fenced code blocks and escapes their content', () => {
  const html = renderMarkdown('```js\nconst a = 1 < 2;\n```');
  assert.match(html, /<pre><code/);
  assert.match(html, /const a = 1 &lt; 2;/);
});

test('renderMarkdown renders inline code, bold text, and lists', () => {
  const html = renderMarkdown('这是 `code` 和 **粗体**\n\n- a\n- b');
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<ul>/);
  assert.match(html, /<li>a<\/li>/);
});

test('renderMarkdown renders headings, blockquotes, and safe links', () => {
  const html = renderMarkdown('# 标题\n> 引用\n\n[示例](https://example.com)');
  assert.match(html, /<h1>标题<\/h1>/);
  assert.match(html, /<blockquote>引用<\/blockquote>/);
  assert.match(html, /<a href="https:\/\/example\.com"/);
});

test('renderMarkdown does not turn javascript: links into anchors', () => {
  const html = renderMarkdown('[坏](javascript:alert(1))');
  assert.equal(html.includes('<a '), false);
  assert.match(html, /\[坏\]/);
});

test('renderMarkdown shows sandbox file links as unavailable labels', () => {
  const html = renderMarkdown('[下载完整 PDF 文档](sandbox:/mnt/data/report.pdf)');
  assert.match(
    html,
    /<span class="file-link is-unavailable" title="sandbox:\/mnt\/data\/report\.pdf">下载完整 PDF 文档<\/span>/
  );
  assert.equal(html.includes('[下载完整 PDF 文档]'), false);
});

test('renderMarkdown does not hang on an incomplete code fence line', () => {
  const html = renderMarkdown('```js extra\n下一行');
  assert.match(html, /```js extra/);
  assert.match(html, /下一行/);
});

test('formatMaybeJson formats JSON and returns null for non-JSON input', () => {
  assert.equal(formatMaybeJson('{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(formatMaybeJson('[1,2]'), '[\n  1,\n  2\n]');
  assert.equal(formatMaybeJson('hello'), null);
  assert.equal(formatMaybeJson(''), null);
  assert.equal(formatMaybeJson('{bad'), null);
});

test('renderMarkdown renders local images as img tags to be resolved later', () => {
  const html = renderMarkdown('![页头实机效果](session-hub-logo/live-header.png)');
  assert.match(html, /<img /);
  assert.match(html, /data-image-src="session-hub-logo\/live-header\.png"/);
  assert.match(html, /alt="页头实机效果"/);
  assert.equal(html.includes('<a '), false);
});

test('renderMarkdown rejects unsafe image URLs such as javascript:', () => {
  const html = renderMarkdown('![坏](javascript:alert(1))');
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('javascript:alert'), true);
});

test('renderMarkdown escapes tags in image alt text', () => {
  const html = renderMarkdown('![<script>x</script>](a.png)');
  assert.equal(html.includes('<script>'), false);
  assert.match(html, /alt="&lt;script&gt;x&lt;\/script&gt;"/);
});

test('renderMarkdown marks local file links as viewable in the browser', () => {
  const html = renderMarkdown('[cordis.patch.yml:58-62](/Users/felinx/.dsh/profiles/desktop/cordis.patch.yml#L58-L62)');
  assert.match(html, /<a class="file-link" data-file-href="\/Users\/felinx\/\.dsh\/profiles\/desktop\/cordis\.patch\.yml#L58-L62"/);
  assert.match(html, />cordis\.patch\.yml:58-62<\/a>/);
  assert.doesNotMatch(html, /<a href="\/Users/);
});

test('renderMarkdown distinguishes anchors from relative file links', () => {
  const anchor = renderMarkdown('[跳到说明](#说明)');
  assert.match(anchor, /<a href="#说明"/);
  assert.equal(anchor.includes('data-file-href'), false);

  const file = renderMarkdown('[说明](docs/README.md)');
  assert.match(file, /data-file-href="docs\/README\.md"/);
  assert.doesNotMatch(file, /<a href="docs/);
});

test('renderMarkdown renders remote images as external links instead of img tags blocked by CSP', () => {
  const html = renderMarkdown('![npm](https://img.shields.io/npm/v/dsh-lark-channel)');
  assert.equal(html.includes('<img'), false);
  assert.match(
    html,
    /<a class="image-external" href="https:\/\/img\.shields\.io\/npm\/v\/dsh-lark-channel" target="_blank" rel="noopener noreferrer" title="https:\/\/img\.shields\.io\/npm\/v\/dsh-lark-channel">npm<\/a>/
  );
});

test('renderMarkdown renders GFM tables with inline formatting and alignment', () => {
  const html = renderMarkdown([
    '| Slogan | 表达侧重点 | 特点 |',
    '|---|:---:|---|',
    '| Get Things Done with AI. | AI 赋能 | 通俗，但定位宽泛 |',
    '| `code` | **粗体** | 第三 |'
  ].join('\n'));

  assert.match(html, /<div class="table-wrap"><table>/);
  assert.match(
    html,
    /<thead><tr><th>Slogan<\/th><th class="align-center">表达侧重点<\/th><th>特点<\/th><\/tr><\/thead>/
  );
  assert.match(html, /<tbody><tr><td>Get Things Done with AI\.<\/td>/);
  assert.match(html, /<td><code>code<\/code><\/td>/);
  assert.match(html, /<td class="align-center"><strong>粗体<\/strong><\/td>/);
});

test('renderMarkdown escapes raw HTML inside table cells', () => {
  const html = renderMarkdown('| a |\n|---|\n| <img src=x onerror=alert(1)> |');
  assert.equal(html.includes('<img'), false);
  assert.match(html, /&lt;img/);
});

test('renderMarkdown keeps escaped pipes inside table cells', () => {
  const html = renderMarkdown('| a | b |\n|---|---|\n| x \\| y | z |');
  assert.match(html, /<td>x \| y<\/td>/);
  assert.match(html, /<td>z<\/td>/);
});

test('renderMarkdown starts and ends a table without swallowing adjacent paragraphs', () => {
  const html = renderMarkdown('说明\n| a | b |\n|---|---|\n| 1 | 2 |\n尾声');
  assert.match(html, /<p>说明<\/p>/);
  assert.match(html, /<table>/);
  assert.match(html, /<p>尾声<\/p>/);
});

test('renderMarkdown renders unknown markup component blocks as escaped preformatted text', () => {
  const input = [
    '<widget background="#123b32" theme="dark" radius="xl" padding={6} align="center" gap={3}>',
    '<svg viewBox="0 0 80 80" size="64px">',
    '{#each [[40,17],[60,28.5]] as p,i}',
    '<circle cx={p[0]} cy={p[1]} r="9.5" fill="#b6e9d5" opacity={.65+i*.07}/>',
    '{/each}',
    '</svg>',
    '<title size="2xl" color="#ffffff">Hively 合粒</title>',
    '</widget>',
    '',
    '后面的说明'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<pre class="raw-markup"><code>/);
  assert.match(html, /&lt;widget background=&quot;#123b32&quot;/);
  assert.match(html, /&lt;svg viewBox=&quot;0 0 80 80&quot; size=&quot;64px&quot;&gt;/);
  assert.match(html, /\{#each \[\[40,17\],\[60,28\.5\]\] as p,i\}/);
  assert.match(html, /&lt;\/widget&gt;/);
  assert.equal(html.includes('<widget'), false);
  assert.equal(html.includes('<circle'), false);
  assert.equal(html.includes('<svg'), false);
  assert.match(html, /<p>后面的说明<\/p>/);
});

test('renderMarkdown renders the known component DSL as a safe card', () => {
  const input = [
    '<box background="#123b32" theme="dark" radius="xl" padding={6} align="center" gap={3}>',
    '<svg viewBox="0 0 80 80" size="64px">',
    '{#each [[40,17],[60,28.5],[60,51.5],[40,63],[20,51.5],[20,28.5]] as p,i}',
    '<circle cx={p[0]} cy={p[1]} r="9.5" fill="#b6e9d5" opacity={.65+i*.07}/>',
    '{/each}',
    '<circle cx="40" cy="40" r="10" fill="#ffffff"/>',
    '</svg>',
    '<title size="2xl" color="#ffffff">Hively 合粒</title>',
    '<spacer minSize={3}/>',
    '<title size="2xl" color="#ffffff" textAlign="center">Get Things Done with AI Agents.</title>',
    '<title size="xl" color="#b6e9d5" textAlign="center">让 AI 合力，把事情做成。</title>',
    '<spacer minSize={3}/>',
    '<text size="sm" color="#b6e9d5">Goal-Driven AI Workspace</text>',
    '<text size="sm" color="#b6e9d5">目标驱动的 AI 工作平台</text>',
    '</box>',
    '',
    '后面的说明'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<div class="rich-card"/);
  assert.match(html, /background-color:#123b32/);
  assert.match(html, /border-radius:24px/);
  assert.match(html, /padding:24px/);
  assert.match(html, /gap:12px/);
  assert.match(html, /<svg[^>]*viewBox="0 0 80 80"/);
  assert.equal((html.match(/<circle/g) ?? []).length, 7);
  assert.match(html, /opacity="0.65"/);
  assert.match(html, /opacity="1"/);
  assert.match(html, />Hively 合粒</);
  assert.match(html, />Get Things Done with AI Agents\.</);
  assert.match(html, />让 AI 合力，把事情做成。</);
  assert.match(html, />Goal-Driven AI Workspace</);
  assert.match(html, />目标驱动的 AI 工作平台</);
  assert.match(html, /class="rich-card-spacer" style="flex:1 1 0;height:0;min-height:12px"/);
  assert.equal(html.includes('{#each'), false);
  assert.equal(html.includes('<box'), false);
  assert.equal(html.includes('raw-markup'), false);
  assert.match(html, /<p>后面的说明<\/p>/);
});

test('renderMarkdown lets spacers grow along the container direction', () => {
  const html = renderMarkdown(
    '<row><text>A</text><spacer/><text>B</text></row>\n<column><spacer min-size="2"/><text>C</text></column>'
  );
  assert.match(html, /class="rich-card-spacer" style="flex:1 1 0;width:0;min-width:4px"/);
  assert.match(html, /class="rich-card-spacer" style="flex:1 1 0;height:0;min-height:8px"/);
});

test('renderMarkdown keeps svg group paint attributes and inherits font size', () => {
  const html = renderMarkdown(
    '<box><svg viewBox="0 0 100 60">' +
    '<g fill="none" stroke="currentColor" strokeOpacity=".5"><path d="M10 10 H90"/></g>' +
    '<g fontSize="9"><text x="10" y="30">A</text></g>' +
    '</svg></box>'
  );
  assert.match(html, /<g fill="none" stroke="currentColor" stroke-opacity="0.5">/);
  assert.match(html, /<g font-size="9px"><text x="10" y="30" font-size="9px">A<\/text><\/g>/);
});

test('renderMarkdown gives rows a default gap and honors explicit gaps', () => {
  const html = renderMarkdown(
    '<row><text>A</text><text>B</text></row>\n<row gap={1}><text>C</text><text>D</text></row>'
  );
  assert.match(html, /flex-direction:row;align-items:center;justify-content:flex-start;box-sizing:border-box;min-width:0;gap:8px/);
  assert.match(html, /flex-direction:row;align-items:center;justify-content:flex-start;box-sizing:border-box;min-width:0;gap:4px/);
});

test('renderMarkdown ignores unsafe card attributes and escapes card text', () => {
  const input = [
    '<box background="url(javascript:alert(1))" padding="4" onclick="alert(1)">',
    '<title color="red; background:url(x)" textAlign="center">A &amp; B</title>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<div class="rich-card"/);
  assert.match(html, /padding:16px/);
  assert.equal(html.includes('onclick'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.equal(html.includes('background:url'), false);
  assert.equal(html.includes('background-color'), false);
  assert.match(html, />A &amp;amp; B</);
});

test('renderMarkdown falls back to raw source when a card contains unknown components', () => {
  const html = renderMarkdown([
    '<box background="#123b32">',
    '<widget>text</widget>',
    '</box>'
  ].join('\n'));

  assert.match(html, /<pre class="raw-markup"><code>/);
  assert.match(html, /&lt;box background=&quot;#123b32&quot;&gt;/);
  assert.match(html, /&lt;widget&gt;text&lt;\/widget&gt;/);
  assert.equal(html.includes('<widget'), false);
});

test('renderMarkdown keeps card blocks together across blank lines', () => {
  const html = renderMarkdown([
    '<box background="#123b32">',
    '<title>One</title>',
    '',
    '<text>Two</text>',
    '</box>',
    '',
    '后面的说明'
  ].join('\n'));

  assert.match(html, /<div class="rich-card"/);
  assert.match(html, />One</);
  assert.match(html, />Two</);
  assert.equal(html.includes('raw-markup'), false);
  assert.match(html, /<p>后面的说明<\/p>/);
});

test('renderMarkdown renders layouts, icons, captions and inline markdown in cards', () => {
  const input = [
    '<box border radius="xl" padding={3} gap={2}>',
    '  <row align="center">',
    '    <box size="48px" radius="lg" background="surface-secondary" align="center" justify="center"><icon name="laptop" size="2xl" color="#16867e"/></box>',
    '    <box flex={1} gap={1}>',
    '      **Hively Local**',
    '      <caption>单机个人版 · MVP</caption>',
    '      面向个人用户，安装即用。',
    '    </box>',
    '  </row>',
    '  <divider/>',
    '  <grid columns={2} gap={2}>',
    '    {#each [{t:"Local",d:"个人单机"},{t:"Cloud",d:"公网服务"}] as a}',
    '      <grid-item><box background="surface-secondary" radius="md" padding={2} align="center"><text size="sm">{a.t}</text><caption>{a.d}</caption></box></grid-item>',
    '    {/each}',
    '  </grid>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<div class="rich-card"/);
  assert.match(html, /border:1px solid #e2e8f0/);
  assert.match(html, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(html, /class="rich-card-icon"/);
  assert.match(html, /<strong>Hively Local<\/strong>/);
  assert.match(html, /单机个人版 · MVP/);
  assert.match(html, />Local</);
  assert.match(html, />Cloud</);
  assert.match(html, /个人单机/);
  assert.match(html, /公网服务/);
  assert.match(html, /class="rich-card-divider"/);
  assert.equal(html.includes('<grid'), false);
  assert.equal(html.includes('{#each'), false);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown evaluates card conditionals, object attributes and SVG template paths', () => {
  const input = [
    '<box border={{size:1,color:"#5476b9"}} radius="lg" padding={2}>',
    '<svg viewBox="0 0 340 100" width="100%">',
    '{#each [{x:10,t:"A"},{x:120,t:"B"}] as a,i}',
    '<rect x={a.x} y={i*20} width="80" height="16" rx="4" fill={i>=1?"#16867e20":"#8888880d"} stroke={i>=1?"#16867e":"#888888"} strokeOpacity=".45"/>',
    '<text x={a.x+4} y={i*20+12} fontSize="11" fontWeight="600" fill="currentColor">{a.t}</text>',
    '{#if i<1}<path d={`M${a.x} 20 v8`} stroke="currentColor" fill="none"/>{/if}',
    '{/each}',
    '</svg>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /border:1px solid #5476b9/);
  assert.match(html, /viewBox="0 0 340 100"/);
  assert.match(html, /width:100%/);
  assert.match(html, /fill="#8888880d"/);
  assert.match(html, /fill="#16867e20"/);
  assert.match(html, /stroke-opacity="0.45"/);
  assert.match(html, /font-weight="600"/);
  assert.match(html, /<path d="M10 20 v8"/);
  assert.equal((html.match(/<rect/g) ?? []).length, 2);
  assert.equal(html.includes('{#if'), false);
  assert.equal(html.includes('${'), false);
});

test('renderMarkdown renders each over strings and if/else branches', () => {
  const input = [
    '<box>',
    '{#each ["Claude","Codex"] as a,i}',
    '<box><text>{i+1}. {a}</text></box>',
    '{/each}',
    '{#if false}<text>hidden</text>{:else}<caption>shown</caption>{/if}',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, />1\. Claude</);
  assert.match(html, />2\. Codex</);
  assert.match(html, />shown</);
  assert.equal(html.includes('hidden'), false);
  assert.equal(html.includes('{:else}'), false);
});

test('renderMarkdown rejects unsafe properties in card expressions', () => {
  const html = renderMarkdown(
    '<box>{#each [{t:"A"}] as a}<text>{a.constructor}</text>{/each}</box>'
  );
  assert.match(html, /<pre class="raw-markup"><code>/);
  assert.equal(html.includes('constructor'), true);
  assert.equal(html.includes('<text'), false);
});

test('renderMarkdown does not evaluate card expressions that reference unknown values', () => {
  const html = renderMarkdown([
    '<box>',
    '<title>{alert(1)}</title>',
    '</box>'
  ].join('\n'));

  assert.match(html, /<pre class="raw-markup"><code>/);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('alert(1)'), true);
});

test('renderMarkdown renders else-if chains in cards', () => {
  const html = renderMarkdown([
    '<box>',
    '{#if 2>3}<text>first</text>{:else if 2>1}<text>second</text>{:else}<text>third</text>{/if}',
    '</box>'
  ].join('\n'));

  assert.match(html, /<div class="rich-card-text"[^>]*>second<\/div>/);
  assert.equal(html.includes('first</div>'), false);
  assert.equal(html.includes('third</div>'), false);
  assert.equal(html.includes('{:else'), false);
});

test('renderMarkdown renders body declarations as card context', () => {
  const input = [
    '{@body',
    'const [items, setItems] = useState(["Alpha","Beta"]);',
    'const active = items.find(x => x === "Beta") || items[0];',
    'const [count] = React.useState(items.length);',
    '}',
    '<box>',
    '<title>{active}</title>',
    '<text>{count}</text>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<div class="rich-card-title"[^>]*>Beta<\/div>/);
  assert.match(html, /<div class="rich-card-text"[^>]*>2<\/div>/);
  assert.equal(html.includes('@body'), false);
  assert.equal(html.includes('useState'), false);
});

test('renderMarkdown evaluates safe card helper expressions', () => {
  const input = [
    '{@body',
    'const agents = [{id:"a",name:"Alpha",ok:true},{id:"b",name:"Beta",ok:false}];',
    'const picked = agents.find(a => a.id === "b")?.name || "none";',
    'const names = agents.filter(a => a.ok).map(a => a.name.toUpperCase()).join(",");',
    'const count = Math.max(2, Math.floor(agents.length * 1.5));',
    'const slots = Array.from({length:3}, (_, i) => i + 1);',
    'const total = slots.reduce((sum, n) => sum + n, 0);',
    '}',
    '<box>',
    '<text>{picked}</text>',
    '<text>{names}</text>',
    '<text>{count}</text>',
    '<text>{total}</text>',
    '<text>{slots.includes(2) && agents.some(a => a.ok) ? "yes" : "no"}</text>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<div class="rich-card-text"[^>]*>Beta<\/div>/);
  assert.match(html, /<div class="rich-card-text"[^>]*>ALPHA<\/div>/);
  assert.match(html, /<div class="rich-card-text"[^>]*>3<\/div>/);
  assert.match(html, /<div class="rich-card-text"[^>]*>6<\/div>/);
  assert.match(html, /<div class="rich-card-text"[^>]*>yes<\/div>/);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown renders static form controls in cards', () => {
  const input = [
    '<box>',
    '<label>助手名称</label>',
    '<input value="Claude Opus" placeholder="名称"/>',
    '<select value="Codex" options={["Claude Code","Codex"].map(v=>({label:v,value:v}))}/>',
    '<slider min={1} max={8} value={4}/>',
    '<textarea value="多行说明" rows={3}/>',
    '<checkbox checked={true} lineThrough>启用</checkbox>',
    '<button size="sm" variant="outline" block><icon name="plus" size="sm"/> 保存</button>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<div class="rich-card-label"[^>]*>助手名称<\/div>/);
  assert.match(html, /class="rich-card-input"[^>]*>Claude Opus</);
  assert.match(html, /class="rich-card-select-value"[^>]*>Codex</);
  assert.match(html, /class="rich-card-slider"/);
  assert.match(html, /class="rich-card-textarea"[^>]*>多行说明</);
  assert.match(html, /class="rich-card-checkbox-box is-checked"/);
  assert.match(html, /class="rich-card-button[^"]*is-block/);
  assert.match(html, /保存/);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown renders selected choices in segmented and radio controls', () => {
  const input = [
    '<card gap={2}>',
    '<segmented-control value="cloud" options={[{label:"Local",value:"local"},{label:"Cloud",value:"cloud"}]}/>',
    '<radio-group value="24">',
    '<radio value="0">不缓存</radio>',
    '<radio value="24">缓存 24 小时</radio>',
    '</radio-group>',
    '</card>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /class="rich-card-segment is-active"[^>]*>Cloud</);
  assert.match(html, /class="rich-card-segment"[^>]*>Local</);
  assert.match(html, /class="rich-card-radio is-active"/);
  assert.match(html, /缓存 24 小时/);
  assert.equal((html.match(/is-active/g) ?? []).length, 2);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown renders lists, badges, pressables and standalone components', () => {
  const input = [
    '<box>',
    '<list marker="number">',
    '<list-item><text>第一项</text></list-item>',
    '<list-item><text>第二项</text></list-item>',
    '</list>',
    '<badge color="success">本地运行</badge>',
    '<pressable border padding={2}><text>可点击区域</text></pressable>',
    '</box>',
    '<caption>独立说明文字</caption>',
    '<segmented-control value="a" options={[{label:"A",value:"a"}]}/>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /class="rich-card-list"/);
  assert.match(html, /class="rich-card-list-marker"[^>]*>1</);
  assert.match(html, /class="rich-card-list-marker"[^>]*>2</);
  assert.match(html, /class="rich-card-badge"/);
  assert.match(html, /class="rich-card-pressable"/);
  assert.match(html, /<div class="rich-card-caption"[^>]*>独立说明文字<\/div>/);
  assert.match(html, /class="rich-card-segment is-active"[^>]*>A</);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown evaluates Object values and flatMap in card expressions', () => {
  const input = [
    '{@body',
    'const groups = [{items:["a","b"]},{items:["c"]}];',
    'const [done,setDone] = useState({0:true,1:false});',
    'const allItems = groups.flatMap(g => g.items);',
    '}',
    '<box>',
    '<text>{Object.values(done).filter(Boolean).length}/{allItems.length}</text>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /<div class="rich-card-text"[^>]*>1\/3<\/div>/);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown supports spread in body declarations', () => {
  const input = [
    '{@body',
    'const base = [{id:1},{id:2}];',
    'const extra = [{id:3}];',
    'const all = [...base, ...extra].map(w => ({...w, label: "W" + w.id}));',
    '}',
    '<box>',
    '{#each all as w}<text>{w.label}</text>{/each}',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, />W1</);
  assert.match(html, />W3</);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown supports toLocaleString in card expressions', () => {
  const input = [
    '{@body',
    'const counts = [{n:"A",v:(66*2).toLocaleString()},{n:"B",v:(3286*1).toLocaleString()}];',
    '}',
    '<box>{#each counts as c}<text>{c.v}</text>{/each}</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, />132</);
  assert.match(html, />3,286</);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown evaluates Date values in card declarations', () => {
  const input = [
    '{@body',
    'const [dt] = useState("2026-12-01")',
    'const anchor=new Date((dt||"2026-12-01")+"T00:00:00Z")',
    'const label=anchor.toISOString().slice(0,10)',
    'const year=anchor.getUTCFullYear()',
    'const month=anchor.getUTCMonth()',
    'const stamp=Date.UTC(2026,11,1)',
    '}',
    '<box>',
    '<text>{label}</text><text>{year}</text><text>{month}</text>',
    '<text>{new Date(stamp).toISOString().slice(0,7)}</text>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, />2026-12-01</);
  assert.match(html, />2026</);
  assert.match(html, />11</);
  assert.match(html, />2026-12</);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown renders table components', () => {
  const html = renderMarkdown([
    '<card>',
    '<table>',
    '<table-row><table-cell>模型名称</table-cell><table-cell>启用</table-cell></table-row>',
    '<table-row><table-cell>Sonnet</table-cell><table-cell>是</table-cell></table-row>',
    '</table>',
    '</card>'
  ].join('\n'));

  assert.match(html, /<table class="rich-card-table"/);
  assert.equal((html.match(/<tr[\s>]/g) ?? []).length, 2);
  assert.equal((html.match(/<td[\s>]/g) ?? []).length, 4);
  assert.match(html, />模型名称</);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown renders date-picker components', () => {
  const html = renderMarkdown('<card><row><date-picker value="2026-12-01"/></row></card>');
  assert.match(html, /class="rich-card-date-picker"/);
  assert.match(html, />2026-12-01</);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown renders object padding attributes', () => {
  const html = renderMarkdown('<box padding={{left:3,top:1}}>x</box>');
  assert.match(html, /padding:4px 0 0 12px/);
  assert.equal(html.includes('raw-markup'), false);
});

test('renderMarkdown applies box sizing, clipping, wrapping and grid spans', () => {
  const input = [
    '<grid columns={2}>',
    '<grid-item span={2}><box width="50%" height="40px" min-height="8px" clip>X</box></grid-item>',
    '<row wrap="wrap"><text>a</text><text>b</text></row>',
    '</grid>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /width:50%/);
  assert.match(html, /height:40px/);
  assert.match(html, /min-height:8px/);
  assert.match(html, /overflow:hidden/);
  assert.match(html, /flex-wrap:wrap/);
  assert.match(html, /grid-column:span 2/);
});

test('renderMarkdown resolves extended theme tokens', () => {
  const input = [
    '<box theme="dark" background="surface-tertiary">',
    '<icon name="circle-alert" color="warning"/>',
    '<badge color="success">ok</badge>',
    '<text color="destructive" tabularNums>{1}</text>',
    '</box>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.match(html, /background-color:#334155/);
  assert.match(html, /color:#fbbf24/);
  assert.match(html, /color:#34d399/);
  assert.match(html, /color:#f87171/);
  assert.match(html, /font-variant-numeric:tabular-nums/);
});

test('renderMarkdown renders additional icon names instead of the fallback dot', () => {
  const html = renderMarkdown(
    '<box><icon name="arrow-down"/><icon name="database"/><icon name="network"/>' +
    '<icon name="arrow-up-right"/></box>'
  );
  assert.equal((html.match(/<svg/g) ?? []).length, 4);
  assert.equal(html.includes('r="3.5"'), false);
  assert.match(html, /M12 4v16/);
  assert.match(html, /M7 17 17 7/);
});

test('renderMarkdown renders dashboard status and file icons', () => {
  const names = [
    'alert-triangle', 'files', 'loader', 'minus', 'upload', 'x-circle',
    'users', 'file-spreadsheet', 'bar-chart-3', 'wifi-off', 'circle-x', 'chevron-left'
  ];
  const html = renderMarkdown('<box>' + names.map(name => `<icon name="${name}"/>`).join('') + '</box>');
  assert.equal((html.match(/<svg/g) ?? []).length, names.length);
  assert.equal(html.includes('<circle cx="12" cy="12" r="3.5"/>'), false);
});

test('renderMarkdown keeps pipes inside table code spans', () => {
  const html = renderMarkdown('| a | b |\n|---|---|\n| `x | y` | z |');
  assert.match(html, /<td><code>x \| y<\/code><\/td>/);
  assert.match(html, /<td>z<\/td>/);
});

test('renderMarkdown renders a standalone widget svg with markers and classes', () => {
  const input = [
    '<svg viewBox="0 0 680 396" width="100%" role="img" xmlns="http://www.w3.org/2000/svg">',
    '<title>四步链路</title>',
    '<desc>关闭开关后写入黑名单</desc>',
    '<defs>',
    '<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">',
    '<path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5"/>',
    '</marker>',
    '</defs>',
    '<g class="c-blue"><rect x="140" y="30" width="400" height="56" rx="8" stroke-width="0.5"/></g>',
    '<text class="th" x="340" y="52" text-anchor="middle" dominant-baseline="central">关闭开关</text>',
    '<text class="ts" x="340" y="70">Settings</text>',
    '<line class="arr" x1="340" y1="86" x2="340" y2="118" marker-end="url(#arrow)"/>',
    '</svg>'
  ].join('\n');

  const html = renderMarkdown(input);
  assert.equal(html.includes('raw-markup'), false);
  assert.match(html, /<svg class="rich-card-svg" viewBox="0 0 680 396"/);
  assert.match(html, /<title>四步链路<\/title>/);
  assert.match(html, /<desc>关闭开关后写入黑名单<\/desc>/);
  assert.match(html, /<marker id="arrow"/);
  assert.match(html, /stroke="context-stroke"/);
  assert.match(html, /class="c-blue"/);
  assert.match(html, /class="th"/);
  assert.match(html, /class="arr"/);
  assert.match(html, /marker-end="url\(#arrow\)"/);
});

test('renderMarkdown drops unknown widget classes and unsafe marker references', () => {
  const html = renderMarkdown(
    '<svg viewBox="0 0 10 10">' +
    '<g class="evil c-gray"><rect x="0" y="0" width="5" height="5"/></g>' +
    '<line x1="0" y1="0" x2="5" y2="5" stroke="#000" marker-end="url(https://evil.example/x)"/>' +
    '</svg>'
  );
  assert.equal(html.includes('raw-markup'), false);
  assert.equal(html.includes('evil'), false);
  assert.match(html, /class="c-gray"/);
  assert.equal(html.includes('marker-end'), false);
});

test('renderMarkdown keeps inline text elements inside a title', () => {
  const html = renderMarkdown(
    '<box><title size="3xl">hikick<text color="#16867e" inline={true}>.</text></title></box>'
  );
  assert.equal(html.includes('raw-markup'), false);
  assert.match(html, /<div class="rich-card-title"/);
  assert.match(html, />hikick<span style="color:#16867e">\.<\/span></);
});
