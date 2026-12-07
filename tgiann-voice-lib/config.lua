config = {}

-- The lib taps the FXServer embedded Mumble server, server.cfg needs:
-- set mumble_allowExternalConnections true
config.mumbleHost = "127.0.0.1" -- FXServer embedded mumble host
config.mumblePort = "auto"      -- FXServer game port (embedded mumble listens there). "auto" reads endpoint_add_tcp from server.cfg, else tries 30120-30130; or write the number, e.g. 30121

-- Where recordings go when a script asks for a hosted url (phone call recordings, voice memos)
config.storage = {
    type = "server", -- Which one below is used: "server", "webhook" or "fivemanage"

    server = {              -- Files stay in this resource's recordings folder and reach the players over the game connection (no web server needed)
        transferBps = 1000000, -- Bandwidth used when streaming a recording to a player
    },

    webhook = { -- Files are posted to a Discord webhook
        url = "",
    },

    fivemanage = { -- Files are uploaded to Fivemanage (https://fivemanage.com)
        api = "",  -- Media API key
    },
}
