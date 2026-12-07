// A skill file (skills/**/*.md) imported by the Worker is its text: the
// "Text" module rule in wrangler.jsonc tells Wrangler's bundler (and the test
// runner, which reads the same config) to inline the file as a string.
declare module "*.md" {
  const text: string;
  export default text;
}
