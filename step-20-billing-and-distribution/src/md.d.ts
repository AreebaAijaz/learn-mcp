// The "Text" module rule in wrangler.jsonc bundles any imported .md file as a
// string, so `import skill from "../skills/x/SKILL.md"` is that file's text.
// The Workers runtime has no file system, so this is how the skill files
// travel inside the Worker.
declare module "*.md" {
  const text: string;
  export default text;
}
