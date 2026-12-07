const plugin = require("@opencode/plugin");

const provider = "antigravity-acp";
const title = "Antigravity settings";
const modes = { default: "Ask", plan: "Plan", "accept-edits": "Accept edits", auto: "Auto" };

module.exports = plugin.defineWindow((ctx) => {
    const composer = ctx.GetService("Composer");
    const sessions = ctx.GetService("Sessions");
    const server = ctx.GetService("Server");
    const dialog = ctx.GetService("Dialog");
    const toast = ctx.GetService("Toast");
    let open = false;

    function available(sessionId) {
        const session = sessions.Routed();
        return session != null && (!sessionId || session.id === sessionId) && composer.Model()?.providerId === provider;
    }

    async function rpc(session, method, args) {
        const path = `/api/rpc/${provider}/${method}?location%5Bdirectory%5D=${server.EncodeUri(session.directory)}`;
        const response = await server.RequestAsync("POST", path, { input: { sessionID: session.id, ...args } }, { server: session.serverId });
        if (!response.ok) throw new Error(response.error || `HTTP ${response.status}`);
        const state = response.json?.output ?? response.json?.data?.output;
        if (state?.sessionID !== session.id || typeof state.codeModeEnabled !== "boolean" || !modes[state.mode]) {
            throw new Error("Unexpected settings from OpenCode");
        }
        return state;
    }

    function configure(sessionId) {
        if (open || !available(sessionId)) return;
        const session = sessions.Routed();
        open = true;
        task.spawn(async () => {
            try {
                const state = await rpc(session, "getState", {});
                if (!available(session.id)) return;
                const bridge = state.codeModeEnabled ? "code" : "pure";
                const options = [
                    { value: "code", label: "Code Mode", group: "Workspace tools" },
                    { value: "pure", label: "Pure ACP", group: "Workspace tools" },
                    ...Object.entries(modes).map(([value, label]) => ({ value, label, group: "Approval mode" })),
                ];
                for (const choice of options) {
                    if (choice.value === bridge || choice.value === state.mode) choice.label += "  ✓";
                }
                const next = await dialog.SelectAsync({ title: state.recovery ? title + " · " + state.recovery : title, options, value: bridge });
                if (!next || next === bridge || next === state.mode || !available(session.id)) return;
                const tools = next === "code" || next === "pure";
                const saved = tools
                    ? await rpc(session, "setCodeMode", { codeModeEnabled: next === "code" })
                    : await rpc(session, "setMode", { mode: next });
                toast.Info(title, tools ? (saved.codeModeEnabled ? "Code Mode" : "Pure ACP") : modes[saved.mode]);
            } catch (err) {
                toast.Error(title, String(err));
            } finally {
                open = false;
            }
        });
    }

    ctx.AddCommand({
        id: "settings",
        title,
        section: "session",
        requiresSession: true,
        slash: { name: "agy-settings" },
        keywords: "ACP approval permissions code mode workspace tools",
        enabled: () => available(),
        run: () => configure(),
    });
    ctx.AddMenuItem({
        menu: "session.panel",
        id: "settings",
        title,
        keybind: `${provider}.settings`,
        when: available,
        run: configure,
    });
});
