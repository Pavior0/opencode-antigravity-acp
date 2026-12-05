local plugin = require("@opencode/plugin")
local ui = require("@opencode/ui")

local title = "Antigravity ACP"
local approvalModes = {
    { id = "default", label = "Ask" },
    { id = "plan", label = "Plan" },
    { id = "accept-edits", label = "Accept edits" },
    { id = "auto", label = "Auto" },
}
local approvalLabels = {}
for _, mode in approvalModes do
    approvalLabels[mode.id] = mode.label
end

return plugin.defineWindow(function(ctx)
    local composer = ctx:GetService("Composer")
    local server = ctx:GetService("Server")
    local toast = ctx:GetService("Toast")
    local popover = ctx:GetService("Popover")

    local function request(props, method, input)
        local called, response = pcall(function()
            return server:RpcAsync("antigravity-acp", method, { input = input }, {
                directory = props.directory,
            })
        end)
        if not called or response == nil then
            toast:Error(title, if called then "No response from OpenCode" else tostring(response))
            return
        end
        if not response.ok then
            toast:Error(title, response.error or `HTTP {response.status}`)
            return
        end
        local body = response.json
        local state = if type(body) == "table" then body.output else nil
        if type(state) ~= "table" or state.sessionID ~= props.sessionId
            or type(state.codeModeEnabled) ~= "boolean" or type(state.mode) ~= "string"
            or approvalLabels[state.mode] == nil
        then
            toast:Error(title, "Unexpected session settings from OpenCode")
            return
        end
        local bridge = if state.codeModeEnabled then "+ Code Mode" else "Pure ACP"
        toast:Info(title, `{bridge} · {approvalLabels[state.mode]}`)
    end

    ctx:AddComposerPill({
        id = "antigravity",
        show = function(props)
            local model = composer:Model()
            if props.sessionId == "" or not model or model.providerId ~= "antigravity-acp" then
                return nil
            end
            return { label = title }
        end,
        renderMenu = function(view, props)
            local function action(id, label, method, input)
                return ui.button({
                    key = id,
                    text = label,
                    size = "small",
                    onPress = view:Handler(function()
                        popover:Close()
                        task.spawn(function()
                            request(props, method, input)
                        end)
                    end),
                })
            end
            local sid = props.sessionId
            local approvals = {}
            for _, mode in approvalModes do
                table.insert(approvals, action(mode.id, mode.label, "setMode", { sessionID = sid, mode = mode.id }))
            end
            return ui.col({ w = "full", gap = 8, pad = 8, align = "start" }, {
                action("status", "Show current settings", "getState", { sessionID = sid }),
                ui.text("Tool bridge"),
                ui.row({ gap = 4, wrap = true }, {
                    action("code", "+ Code Mode", "setCodeMode", { sessionID = sid, codeModeEnabled = true }),
                    action("pure", "Pure ACP", "setCodeMode", { sessionID = sid, codeModeEnabled = false }),
                }),
                ui.text("Approval mode"),
                ui.row({ gap = 4, wrap = true }, approvals),
            })
        end,
    })
end)
