const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const id = "antigravity-acp";
const title = "Antigravity ACP";
const modes = { default: "Ask", plan: "Plan", "accept-edits": "Accept edits", auto: "Auto" };

module.exports = plugin.defineWindow((ctx) => {
    const composer = ctx.GetService("Composer");
    const server = ctx.GetService("Server");
    const toast = ctx.GetService("Toast");
    const popover = ctx.GetService("Popover");

    async function request(props, method, input) {
        try {
            const path = `/api/rpc/${id}/${method}?location%5Bdirectory%5D=${server.EncodeUri(props.directory)}`;
            const response = await server.RequestAsync("POST", path, { input });
            if (!response.ok) {
                toast.Error(title, response.error || `HTTP ${response.status}`);
                return;
            }
            const state = response.json?.output ?? response.json?.data?.output;
            if (state?.sessionID !== props.sessionId || typeof state.codeModeEnabled !== "boolean" || !modes[state.mode]) {
                toast.Error(title, "Unexpected session settings from OpenCode");
                return;
            }
            toast.Info(title, `${state.codeModeEnabled ? "+ Code Mode" : "Pure ACP"} · ${modes[state.mode]}`);
        } catch (err) {
            toast.Error(title, String(err));
        }
    }

    ctx.AddComposerPill({
        id: "antigravity",
        show(props) {
            return props.sessionId && composer.Model()?.providerId === id ? { label: title } : null;
        },
        renderMenu(view, props) {
            const sessionID = props.sessionId;
            function action(key, text, method, input) {
                return ui.button({
                    key, text, size: "small",
                    onPress: () => {
                        popover.Close();
                        task.spawn(() => request(props, method, input));
                    },
                });
            }
            return ui.col({ w: "full", gap: 8, pad: 8, align: "start" }, [
                action("status", "Show current settings", "getState", { sessionID }),
                ui.text("Tool bridge"),
                ui.row({ gap: 4, wrap: true }, [
                    action("code", "+ Code Mode", "setCodeMode", { sessionID, codeModeEnabled: true }),
                    action("pure", "Pure ACP", "setCodeMode", { sessionID, codeModeEnabled: false }),
                ]),
                ui.text("Approval mode"),
                ui.row({ gap: 4, wrap: true }, Object.entries(modes).map(([mode, label]) =>
                    action(mode, label, "setMode", { sessionID, mode })
                )),
            ]);
        },
    });
});
