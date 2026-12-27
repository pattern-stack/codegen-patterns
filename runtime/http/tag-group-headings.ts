/**
 * The bounded contexts on the API document's page (HONO-2): a Swagger UI plugin that says, going down the page, each change
 * of group of the document's `x-tagGroups`: a heading above the group's tags, which opens and closes all of the group, or a
 * line where tags of no group follow. The groups come from the document alone, so one without them looks as it did. Used by the Hono page (`api-page.ts`) and by Nest's `main.ts`.
 *
 * The plugin is a source text, not a TypeScript function: the browser gets its own source, and a transpiler may write into
 * a function calls to helpers that the browser doesn't have. Nothing outside the text is there. It holds no `</`, which
 * would end the script it is written into, and no `$` (Nest puts its script into a file with `String.replace`). Nothing is built from the text in the server, so an app that forbids code from
 * strings (`--disallow-code-generation-from-strings`) still starts.
 */
export const tagGroupHeadings = `function (system) {
var CSS =
  '.swagger-ui .tag-group-heading{display:block;width:100%;margin:32px 0 8px;padding:0 0 8px;border:0;border-bottom:2px solid;' +
  'border-radius:0;box-shadow:none;background:none;color:inherit;font-family:inherit;font-size:24px;font-weight:700;text-align:left;cursor:pointer}' +
  '.swagger-ui .tag-group-heading small{margin-left:8px;font-size:14px;font-weight:400}' +
  '.swagger-ui .tag-group-heading:focus-visible{outline:2px solid;outline-offset:2px}' +
  '.swagger-ui .tag-group-end{margin:32px 0 8px;border:0;border-top:2px solid;color:inherit}';
var has = function (group, tag) {
  var tags = group.get && group.get('tags');
  return !!tags && !!tags.includes && tags.includes(tag);
};
return {
  wrapComponents: {
    OperationTag: function (Original) {
      return function (props) {
        var h = system.React.createElement;
        var groups = system.specSelectors.specJson().get('x-tagGroups');
        if (!groups || !groups.find) return h(Original, props);
        // The tags the page shows, in its order: a group may name one that has no operation.
        var shown = system.specSelectors.taggedOperations().keySeq().toArray();
        var groupOf = function (tag) {
          return groups.find(function (one) { return has(one, tag); });
        };
        var group = groupOf(props.tag);
        var above = shown[shown.indexOf(props.tag) - 1];
        var before = above === undefined ? undefined : groupOf(above);
        // Something is said only where the group changes: the new one's heading, or a line that ends the old one.
        if (group === before) return h(Original, props);
        if (!group) return h('div', null, h('hr', { className: 'tag-group-end' }), h(Original, props));
        var tags = shown.filter(function (tag) { return has(group, tag); });
        var expansion = system.getConfigs().docExpansion;
        var isShown = function (tag) {
          return system.layoutSelectors.isShown(['operations-tag', tag], expansion === 'list' || expansion === 'full');
        };
        var open = tags.some(isShown);
        var toggle = function () {
          tags.forEach(function (tag) { system.layoutActions.show(['operations-tag', tag], !open); });
        };
        return h(
          'div',
          null,
          h('style', null, CSS),
          h(
            'button',
            { type: 'button', className: 'tag-group-heading', 'aria-expanded': open, onClick: toggle },
            String(group.get('name')),
            h('small', null, tags.length === 1 ? '1 tag' : tags.length + ' tags'),
          ),
          h(Original, props),
        );
      };
    },
  },
};
}`;

/** A function for Nest, which writes it into its page by its `toString`: the browser runs `source`; the server calls nothing. */
const writtenAs = (source: string): (() => void) => Object.assign(() => {}, { toString: () => source });

/**
 * `swaggerOptions.plugins` for Nest's `SwaggerModule.setup`, which puts the list in place of its own: its own one plugin,
 * then the headings.
 */
export const NEST_SWAGGER_PLUGINS: (() => void)[] = [
  writtenAs('function (system) { return SwaggerUIBundle.plugins.DownloadUrl(system); }'),
  writtenAs(tagGroupHeadings),
];
