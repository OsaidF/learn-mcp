// Vite reads "file.md?raw" imports as the file's text (used by the tests).
declare module "*.md?raw" {
  const text: string;
  export default text;
}
declare module "*.jsonc?raw" {
  const text: string;
  export default text;
}
declare module "*.json?raw" {
  const text: string;
  export default text;
}
