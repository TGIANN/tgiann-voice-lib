exports("GetVoiceConfig", function()
    return {
        mumbleHost = config.mumbleHost,
        mumblePort = config.mumblePort,
        storage = config.storage,
    }
end)


CreateThread(function()
    while GetConvar("mumble_allowExternalConnections", "false") ~= "true" do
        print("^1[tgiann-voice-lib] voice capture needs `set mumble_allowExternalConnections true` in server.cfg, voice will NOT be recorded!^0")
        Wait(60000)
    end
end)
