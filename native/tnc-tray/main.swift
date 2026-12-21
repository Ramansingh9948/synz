// native/tnc-tray/main.swift — the thinknsh menu-bar app (macOS 13+).
//
// A thin shell: it runs `thinknsh dock tray` (src/dock/tray/agent.js) and draws
// the menu that process sends, one JSON object per line on its stdout. Clicks
// go back as {"click": ID} on its stdin, after a confirm dialog when the item
// asks for one. All engine logic lives in the agent.
//
// The agent command comes from the bundle: Resources/node/bin/node and
// Resources/cli/bin/thinknsh.js (installer builds), or Resources/agent.json
// {"node": …, "cli": …} written by `thinknsh dock app install`.

import Cocoa

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private var agent: Process?
    private var agentInput: FileHandle?
    private var buffer = Data()
    private var restarts = 0
    private var quitting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        setIcon("stopped")
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self
        statusItem.menu = menu
        showMessage("Starting…")
        startAgent()
    }

    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        agent?.terminate()
    }

    // MARK: agent process

    private func agentCommand() -> (String, [String])? {
        guard let res = Bundle.main.resourceURL else { return nil }
        let fm = FileManager.default
        let node = res.appendingPathComponent("node/bin/node").path
        let cli = res.appendingPathComponent("cli/bin/synz.js").path
        let legacyCli = res.appendingPathComponent("cli/bin/thinknsh.js").path
        if fm.isExecutableFile(atPath: node) && fm.fileExists(atPath: cli) { return (node, [cli, "dock", "tray"]) }
        if fm.isExecutableFile(atPath: node) && fm.fileExists(atPath: legacyCli) { return (node, [legacyCli, "dock", "tray"]) }
        if let data = try? Data(contentsOf: res.appendingPathComponent("agent.json")),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: String],
           let n = json["node"], let c = json["cli"] {
            return (n, [c, "dock", "tray"])
        }
        return nil
    }

    private func startAgent() {
        guard let (exe, args) = agentCommand() else {
            showMessage("thinknsh not found: run thinknsh dock app install")
            return
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:" + (env["PATH"] ?? "")
        env["FORCE_COLOR"] = "0"
        p.environment = env
        let out = Pipe(), inp = Pipe()
        p.standardOutput = out
        p.standardInput = inp
        p.standardError = FileHandle.nullDevice
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            DispatchQueue.main.async { self?.received(d) }
        }
        p.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async { self?.agentEnded() }
        }
        do {
            try p.run()
            agent = p
            agentInput = inp.fileHandleForWriting
        } catch {
            showMessage("Cannot start thinknsh: \(error.localizedDescription)")
        }
    }

    private func agentEnded() {
        agent = nil
        agentInput = nil
        if quitting { NSApp.terminate(nil); return }
        restarts += 1
        if restarts > 5 { showMessage("thinknsh tray stopped; reopen the app"); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.startAgent() }
    }

    private func received(_ data: Data) {
        if data.isEmpty { return }
        buffer.append(data)
        while let nl = buffer.firstIndex(of: 0x0a) {
            let line = buffer.subdata(in: buffer.startIndex..<nl)
            buffer.removeSubrange(buffer.startIndex...nl)
            handle(line)
        }
    }

    private func handle(_ line: Data) {
        guard let msg = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
        if let menu = msg["menu"] as? [String: Any] { render(menu) }
        if let text = msg["notify"] as? String { notify(text) }
        if msg["exit"] as? Bool == true {
            quitting = true
            NSApp.terminate(nil)
        }
    }

    private func send(_ obj: [String: Any]) {
        guard let input = agentInput, let d = try? JSONSerialization.data(withJSONObject: obj) else { return }
        var line = d
        line.append(0x0a)
        try? input.write(contentsOf: line)
    }

    // MARK: menu

    // The TNC mark (Resources/menubar.png + @2x, a template macOS tints for light and dark),
    // dimmed while dock is not running; a system symbol when the bundle has no icon.
    private func setIcon(_ status: String) {
        let img = Bundle.main.image(forResource: "menubar")
            ?? NSImage(systemSymbolName: status == "running" ? "shippingbox.fill" : "shippingbox", accessibilityDescription: nil)
        img?.isTemplate = true
        img?.accessibilityDescription = "thinknsh dock \(status)"
        statusItem.button?.image = img
        statusItem.button?.appearsDisabled = status != "running"
    }

    private func showMessage(_ text: String) {
        let menu = statusItem.menu!
        menu.removeAllItems()
        let item = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        item.isEnabled = false
        menu.addItem(item)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
    }

    private func render(_ model: [String: Any]) {
        setIcon(model["status"] as? String ?? "stopped")
        let title = model["title"] as? String ?? ""
        statusItem.button?.title = title.isEmpty ? "" : " \(title)"
        let menu = statusItem.menu!
        menu.removeAllItems()
        fill(menu, model["items"] as? [[String: Any]] ?? [])
    }

    private func fill(_ menu: NSMenu, _ items: [[String: Any]]) {
        for it in items {
            if it["separator"] as? Bool == true { menu.addItem(.separator()); continue }
            let item = NSMenuItem(title: it["label"] as? String ?? "", action: nil, keyEquivalent: "")
            item.isEnabled = it["enabled"] as? Bool ?? true
            if it["checked"] as? Bool == true { item.state = .on }
            if let sub = it["items"] as? [[String: Any]] {
                let submenu = NSMenu()
                submenu.autoenablesItems = false
                fill(submenu, sub)
                item.submenu = submenu
            } else {
                item.target = self
                item.action = #selector(clicked(_:))
                item.representedObject = it
            }
            menu.addItem(item)
        }
    }

    @objc private func clicked(_ sender: NSMenuItem) {
        guard let it = sender.representedObject as? [String: Any], let id = it["id"] as? String else { return }
        if let question = it["confirm"] as? String {
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.messageText = question
            alert.alertStyle = .warning
            alert.addButton(withTitle: "Continue")
            alert.addButton(withTitle: "Cancel")
            if alert.runModal() != .alertFirstButtonReturn { return }
        }
        send(["click": id])
    }

    func menuWillOpen(_ menu: NSMenu) {
        send(["refresh": true])
    }

    private func notify(_ text: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", "on run argv\ndisplay notification (item 1 of argv) with title \"thinknsh dock\"\nend run", text]
        try? p.run()
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
