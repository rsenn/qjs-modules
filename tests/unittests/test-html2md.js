import { html2md } from '../../examples/html2md.js';
import { eq, tests } from '../../lib/tinytest.js';

await tests({
  'drops script, style, svg, template and navigation'() {
    eq(
      'text\n',
      html2md(
        '<head><title>t</title><meta charset=u><style>a{}</style></head><body><nav><a href=/>n</a></nav><div><style>.x{}</style><script>if(a<b) "</p>"</script><template><p>no</p></template><svg><title>s</title><path/></svg>text</div><footer>f</footer></body>',
      ),
    );
  },

  'keeps only <main> when there is one'() {
    eq('# T\n\nx\n', html2md('<header>menu</header><main><h1>T</h1><p>x</p></main><div>after</div>'));
  },

  'keeps the lines of a highlighted code block and moves the language to the fence'() {
    eq(
      '```js\nif(a < b) {\n  c();\n}\n```\n',
      html2md('<span>js</span>\n<pre class="brush: js">\n<code><span>if</span>(a &lt; b) {\n  <span>c</span>();\n}\n</code></pre>'),
    );
  },

  'keeps spaces around links and line breaks'() {
    eq('an [x](/x), and [y](/y) end. Next\n', html2md('<p>an <a href="/x">x</a>, and <a href="/y">y</a> end.\nNext</p>'));
  },

  'drops empty emphasis and empty anchors, unwraps heading self links'() {
    eq('## H\n\nb\n', html2md('<h2><a href="#h">H</a></h2><p><em></em><a href="/e"></a>b</p>'));
  },

  'renders tables'() {
    eq('| a | b |\n| --- | --- |\n| 1 | 2 |\n', html2md('<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><p>1</p></td><td>2</td></tr></tbody></table>'));
  },
});
