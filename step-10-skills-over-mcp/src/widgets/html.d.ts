// A built widget (widgets/dist/<name>.html) imported by the Worker is its text:
// the "Text" module rule in wrangler.jsonc tells Wrangler's bundler to inline
// the file as a string.
declare module "*.html" {
  const html: string;
  export default html;
}
