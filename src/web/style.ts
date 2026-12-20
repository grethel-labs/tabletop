// The one stylesheet, served at /style.css. Kept as a module so the build (tsc to dist/) carries it.
export const CSS = `
:root { color-scheme: light dark; --line: #8884; --muted: #888; --accent: #7a4cc2; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; }
header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; padding: .6rem 1rem; border-bottom: 1px solid var(--line); }
header .brand img { display: block; height: 2.25rem; width: auto; }
header nav { display: flex; gap: .8rem; align-items: center; margin-left: auto; }
main { max-width: 52rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.5rem; } h2 { font-size: 1.2rem; margin-top: 2rem; }
a { color: var(--accent); }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .4rem .5rem; border-bottom: 1px solid var(--line); vertical-align: middle; }
form { margin: .5rem 0; }
form.inline { display: inline; margin: 0; }
fieldset { border: 1px solid var(--line); border-radius: .4rem; margin: 1rem 0; }
label { display: block; margin: .3rem 0; }
input, select, button { font: inherit; padding: .3rem .5rem; }
button { cursor: pointer; }
button.danger { color: #b00020; }
.muted, .who { color: var(--muted); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 24rem; overflow-y: auto; font-size: .85rem; padding: .5rem; border: 1px solid var(--line); border-radius: .4rem; }
.eula { white-space: pre-wrap; max-height: 32rem; overflow-y: auto; padding: .5rem .8rem; border: 1px solid var(--line); border-radius: .4rem; }
.notice { padding: .6rem .8rem; border: 1px solid #b0002066; border-radius: .4rem; background: #b0002011; }
`;
