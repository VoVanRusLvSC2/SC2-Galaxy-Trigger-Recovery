# SC2 Galaxy Trigger Recovery

**Galaxy to GUI trigger recovery for StarCraft II.** Convert `MapScript.galaxy` into editable `Triggers` XML for the SC2 Editor. The tool works with `.SC2Map` maps and `.SC2Mod` mods and preserves existing trigger folders and Custom Script where possible.

## Version 3.2.0

[Download 3.2.0 for Windows x64](https://github.com/VoVanRusLvSC2/SC2-Galaxy-Trigger-Recovery/releases/tag/v3.2.0)

- **Installed-SC2** uses data from your StarCraft II installation and can recover missing map lobby attributes.
- **Standalone** downloads a pinned metadata snapshot during setup and runs without StarCraft II. Its recovered output is marked for Editor review.

Open **`Open Recovery.cmd`** from the installed or extracted folder. Select a map or mod and click **Generate Triggers**. For a map, **Insert Triggers Into Map** downloads a recovered copy. The interface also offers a separate Triggers XML download. [Installation and launch guide](INSTALL.md)

To rebuild GUI from Galaxy in a map or mod that lacks `Triggers`, enable **Settings → Recover Galaxy as editable GUI elements**, then select **Generate Triggers**. In recovered mod libraries, functions and variables are grouped by their source Galaxy files. New folder labels are available in all 13 StarCraft II locales. Use **Libraries** to provide any custom dependencies your package requires.

## How recovery works

Follow one pipeline from Galaxy in a `.SC2Map` or `.SC2Mod` to editable triggers and a recovered package. See [mod recovery](MOD_RECOVERY_STATUS.md) for library-specific evidence.

```mermaid
---
config:
  flowchart:
    curve: linear
    nodeSpacing: 24
    rankSpacing: 22
    padding: 10
    wrappingWidth: 200
---
flowchart TB
    accTitle: StarCraft II trigger recovery pipeline
    accDescr: Prepare a map or mod, build the Galaxy AST and resolve dependencies, recover editable GUI with localized source folders, then verify and download a separate package.

    subgraph intake["1 · Open and prepare"]
        direction LR
        entry[".SC2Map or .SC2Mod<br/>Windows app or recover CLI"] --> components["Hash the read-only source<br/>Read Galaxy, Triggers, strings and Attributes"]
        components --> coverage{"Resolve dependencies<br/>and nested includes"}
        resources["Installed SC2 or pinned Standalone data<br/>Matching local packages in Libraries"] --> coverage
        coverage -->|Missing| draft["Report missing packages and symbols<br/>Try partial recovery and offer a draft"]
    end

    subgraph analysis["2 · Build the Galaxy AST and resolve references"]
        direction LR
        source["MapScript.galaxy and owned scripts<br/>Mod library headers and bodies when present"] --> parse["Parse declarations,<br/>expressions and statements"]
        parse --> symbols["Resolve names, types and ownership<br/>Follow cross-file calls and library references"]
        symbols --> program["Build the typed program model<br/>Control flow, events and startup"]
        parse -->|Syntax errors| diagnostics["Report source locations<br/>in SOURCE_DIAGNOSTICS.json"]
    end

    subgraph recovery["3 · Recover editable GUI"]
        direction LR
        binding["Match library and element IDs<br/>Bind parameters, presets and GUI patterns"] --> route{"Existing Triggers<br/>and selected mode"}
        route -->|Usable authored GUI| preserve["Retain or update authored elements<br/>Keep element IDs and existing folders"]
        route -->|GUI absent or empty| fresh["Build a new editable trigger tree"]
        route -->|Full GUI · embedded mod scripts| full["Recover supported functions, variables,<br/>structures and trigger registrations"]
        full --> folders["Follow project directories<br/>One folder per contributing .galaxy file<br/>Group shared definitions without empty folders"]
        preserve --> assembled["Recovered Triggers XML<br/>Keep existing translations<br/>New mod folder labels in 13 locales"]
        fresh --> assembled
        folders -->|Recovered symbols checked against Galaxy| assembled
        attributes["Map attributes and localized strings<br/>Trace Galaxy queries to verified map data"] -->|Applicable map attributes| assembled
    end

    subgraph verification["4 · Verify the result and download"]
        direction LR
        pack["Pack and reopen a separate map or mod<br/>Check preserved archive payloads"] --> generate["Recheck packed GUI where applicable<br/>Compare types, calls, events and startup"]
        generate --> verdict{"Strict benchmark<br/>and offline verdict"}
        verdict -->|Static match or review| recovered["Download the recovered map or mod<br/>Inspect RESULT.json and evidence"]
        verdict -->|Failure| failure["Report diagnostics<br/>Offer a draft if available"]
        recovered -.-> editor["Compile in StarCraft II Editor<br/>Export Galaxy for separate comparison"]
    end

    intake -->|Prepared inputs| analysis
    analysis -->|Parsed and resolved Galaxy| recovery
    recovery -->|Recovered components| verification
    recovery --> xml["Download editable<br/>Triggers XML when available"]

    classDef stage fill:#dce9fd,stroke:#4d6b9b,stroke-width:2px,color:#172d50;
    classDef input fill:#e7eefb,stroke:#4d6b9b,color:#172d50;
    classDef process fill:#e0f4f1,stroke:#387e78,color:#103d3a;
    classDef output fill:#e6f3df,stroke:#58804b,color:#263f1f;
    classDef review fill:#fff0d2,stroke:#aa7435,color:#593b14;
    classDef error fill:#fce4e4,stroke:#ac5858,color:#622424;
    classDef editorStep fill:#eee7fc,stroke:#7760a8,color:#3b2c5a;
    class entry,parse,binding,pack stage;
    class resources,source input;
    class components,coverage,symbols,program,attributes,route,generate,verdict process;
    class fresh,preserve,full,folders,assembled,xml,recovered output;
    class draft review;
    class diagnostics,failure error;
    class editor editorStep;
```

Preserve Source retains authored Custom Script and separate libraries where possible. The **Recover Galaxy as editable GUI elements** option also processes embedded Galaxy in mods without authored GUI. Folder names follow the source paths, and new labels use Galaxy identifiers when the source has no translation.

The source archive stays read-only. The dashed arrow marks the separate Editor check. See [architecture](ARCHITECTURE.md#conversion-flow) for the verification boundaries.

## Documentation

- [Architecture](ARCHITECTURE.md) and [mod recovery](MOD_RECOVERY_STATUS.md)
- [CLI](CLI.md), [API](API.md) and [build instructions](BUILDING.md)
- [Verified map records](maps/verified.md), [historical acceptance records](maps/previously-accepted.md) and [source provenance](SOURCE_STATUS.md)
- [Release history](https://github.com/VoVanRusLvSC2/SC2-Galaxy-Trigger-Recovery/releases)
- [Contributors](CONTRIBUTORS.md) and [third-party notices](THIRD_PARTY_NOTICES.md)
