const TUTORIAL_EN_US = {
    menu: "Tutorial",
    next: "Next",
    back: "Back",
    skip: "Skip",
    done: "Done",
    progress: "{n} / {total}",
    sections: { data: "Data", layers: "Layers", map: "Maps", sql: "SQL" },
    groups: { intro: "Getting started", section: "The {section} screen", header: "Top-right buttons" },
    ask_section: {
        title: "The {section} screen",
        body: "Would you like a tour of the {section} screen you have open?",
        yes: "Show me",
        no: "Skip",
    },
    this_screen: "Go to {section}",
    more: {
        title: "Other screens",
        body: "Would you like to continue with the other screens?",
        yes: "Show me",
        no: "Done",
    },
    steps: {
        welcome: {
            title: "Welcome to kazamap",
            body: "A quick tour of how the screen works. Press Esc to leave at any time.",
        },
        about: {
            title: "What kazamap does",
            body: "kazamap turns PostgreSQL (PostGIS) tables straight into maps. Import files, write SQL, style layers, then share, print or export, all in the browser.",
        },
        rail: {
            title: "Switching screens",
            body: "Data → Layers → Maps. A layer is a table with a look; a map is layers stacked and saved.",
        },
        data: {
            title: "Data",
            body: "The tables in your DB are listed here. Click a row to see its contents as a table and on the map. Long-press to select tables and compare them overlaid on the map.",
        },
        scan: {
            title: "Rescan database",
            body: "Lists the tables in PostgreSQL here. Press this again after changing tables or columns on the DB side.",
        },
        import: {
            title: "Make tables from files or open data",
            body: "Turns files such as CSV, Excel, Shapefile and GeoJSON, data at a URL, or open data chosen from a list into tables.",
        },
        filter: {
            title: "Find tables",
            body: "Filter by name, and group the list by schema or by group.",
        },
        preview: {
            title: "See it on the map",
            body: "Hover over a row to show its shapes here. \"Hide map\" in the header gives the table more room.",
        },
        layers: {
            title: "Layers",
            body: "Everything saved with \"Save as layer\" from a table's map or from SQL is listed here, along with layers shared with you. Click one to see it on the map. Long-press to pick several, then use \"Add to map\" at the bottom to put them on a map.",
        },
        map: {
            title: "Maps",
            body: "Your saved maps are listed here. Open one to stack layers and change how they look.",
        },
        new_map: {
            title: "New map",
            body: "Stack layers and save them under a name. You can share it by link or print it.",
        },
        map_scope: {
            title: "Your maps",
            body: "Switch between your own maps and maps shared with you.",
        },
        basemap: {
            title: "Basemap",
            body: "Switch the basemap here. The buttons above it change the bearing and tilt.",
        },
        sql: {
            title: "SQL",
            body: "Write SQL, run it, and turn the result into a layer with \"Save as layer\".",
        },
        ai: {
            title: "Ask AI",
            body: "Ask AI to find tables, write SQL, draft imports and more.",
        },
        language: {
            title: "Language",
            body: "Switch the language of the screen here.",
        },
        finish: {
            title: "To see this again",
            body: "Choose \"Tutorial\" from this icon's menu at any time. My account (display settings, import and export history, API keys) is here too.",
        },
    },
}

export default TUTORIAL_EN_US
