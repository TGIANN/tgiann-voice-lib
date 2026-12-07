fx_version "cerulean"
games { "gta5", "gta5enhanced" }
lua54 "yes"
version '1.4.0'

escrow_ignore {
    "*.lua",
    "**/*.lua",
}

server_scripts {
	"config.lua",
	"server/main.lua",
	"server/recorder.js",
}
