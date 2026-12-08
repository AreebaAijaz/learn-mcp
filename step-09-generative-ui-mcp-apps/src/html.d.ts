// Wrangler's default module rules bundle any imported .html file as a string
// (the "Text" type), so `import html from "../dist/widgets/x.html"` is that
// file's contents. npm run build:widgets writes those files.
declare module "*.html" {
  const html: string;
  export default html;
}
