-- agent-factory in Rex (https://www.superlogical.com/rex/docs): the actions of the command palette, and the rules
-- that let Rex resume the hosts after a restart. Load it from ~/.config/rex/init.lua:
--
--   local ok, factory = pcall(dofile, os.getenv("HOME") .. "/personal/agent-factory/scripts/rex/agent-factory.lua")
--   if ok then factory.setup{ dir = os.getenv("HOME") .. "/personal/agent-factory" } end
--
-- Then run `rex config reload`. The options of setup:
--
-- | Option | Default | Use |
-- | --- | --- | --- |
-- | dir | required | The checkout of agent-factory that runs the hosts |
-- | repos | each sibling of dir with .agent-factory.json, and dir | The repositories that "Start a run" offers |
-- | args | {} | Arguments for each workflow, for example { swarm = { "--slots", "3" } } |
-- | flags | { "--host-machine" } | The flags that "Start a run" ticks first |
-- | node | node from the PATH of your login shell | The node that the actions run |

local M = {}

local shell = "com.superlogical.terminal.shell"
local node_options = "--disable-warning=ExperimentalWarning"

--- A word for the shell, in quotes when it needs them.
local function quote(word)
  if word:match("^[%w%._/:=@%-]+$") then return word end
  return "'" .. (word:gsub("'", "'\\''")) .. "'"
end

local function command_line(words)
  local quoted = {}
  for i, word in ipairs(words) do quoted[i] = quote(word) end
  return table.concat(quoted, " ")
end

local function basename(path) return path:match("([^/]+)/?$") or path end

local function cut(text, size)
  if #text <= size then return text end
  return text:sub(1, size - 3) .. "..."
end

--- The lines of a command, or nil and an error.
local function lines_of(argv, opts)
  local r, err = rex.exec(argv, opts)
  if r == nil then return nil, err end
  if not r.ok then return nil, (r.stderr ~= "" and r.stderr or r.stdout) end
  local lines = {}
  for line in r.stdout:gmatch("[^\n]+") do lines[#lines + 1] = line end
  return lines
end

function M.setup(options)
  local dir = assert(options.dir, "agent-factory: setup needs dir")
  local node_dir = dir .. "/src/node"
  local args = options.args or {}
  local flags = options.flags or { "--host-machine" }
  local node = options.node

  --- The node of the login shell. The Rex server can have a PATH without it, for example with nvm.
  local function node_path()
    if node then return node end
    local login = os.getenv("SHELL") or "/bin/zsh"
    local lines = lines_of({ login, "-lic", "command -v node" }, { timeout = 10 })
    for _, line in ipairs(lines or {}) do
      if line:match("^/") then node = line end
    end
    node = node or "node"
    return node
  end

  --- The JSON that a script of src/node prints, or nil and an error.
  local function json_of(script, words)
    local argv = { node_path(), node_options, node_dir .. "/" .. script }
    for _, word in ipairs(words) do argv[#argv + 1] = word end
    local r, err = rex.exec(argv, { cwd = dir, timeout = 25 })
    if r == nil then return nil, err end
    if not r.ok then return nil, cut(r.stderr ~= "" and r.stderr or r.stdout, 300) end
    return rex.json.decode(r.stdout)
  end

  --- A shell block that types `words` at its prompt, so that the command gets the environment of your shell and
  --- the shell stays after the command ends. Rex resumes only a host that a shell started.
  local function host_block(label, words)
    return rex.layout.block{
      flavor = shell,
      label = label,
      options = { cwd = dir, initial_input = command_line(words) .. "\n" },
    }
  end

  local function host(script, words)
    local argv = { "node", node_options, node_dir .. "/" .. script }
    for _, word in ipairs(words) do argv[#argv + 1] = word end
    return argv
  end

  local function show(ctx, session_id)
    if ctx.client_id then pcall(rex.client.queue, "session.select", { session_id = session_id }) end
  end

  -- Resume rules (https://www.superlogical.com/rex/docs/customize/resume-rules). A host reports its command with
  -- OSC 7577 when its run starts: node, its options, the script, --run and the run ID. Rex then adds the "keep" flags
  -- of the command line that started the host. Each flag of the hosts is in the list, because Rex does not resume a
  -- program that started with a flag that the rule does not list.
  local value = { "drop", values = 1 }
  local kept = { "keep", values = 1 }
  local host_flags = {
    ["--disable-warning"] = value,
    ["--runs-dir"] = kept, ["--slots"] = kept, ["--wait"] = kept, ["--unit"] = kept,
    ["--host-machine"] = "keep", ["--claude-plan"] = "keep", ["--codex-plan"] = "keep",
    ["--repo"] = value, ["--ask"] = value, ["--ask-file"] = value, ["--base"] = value, ["--budget"] = value,
    ["--models"] = value, ["--parallel"] = value, ["--issue"] = value, ["--program"] = value,
    ["--program-file"] = value, ["--pr"] = value, ["--head"] = value, ["--config"] = value, ["--stack"] = value,
    ["--hotfix"] = "drop", ["--spec"] = "drop", ["--full"] = "drop", ["--ship"] = "drop", ["--new"] = "drop",
    ["--once"] = "drop",
  }
  rex.set("resume.trust.agent_factory", {
    command = { "node", node_options, rex.match.under(node_dir), "--run", rex.match.name },
    flags = host_flags,
  })
  rex.set("resume.trust.agent_factory_inbox", {
    command = { "node", node_options, rex.match.under(node_dir), "watch" },
    flags = { ["--disable-warning"] = value, ["--every"] = kept },
  })

  rex.action{
    name = "agent_factory_answer",
    title = "agent-factory: Answer a Question",
    category = "agent-factory",
    description = "Asks one question of a run. The hosts of agent-factory run it in a Rex terminal.",
    args = { title = "string", question = "string", why = "string?", options = "array", recommendation = "string?", timeout = "number?" },
    run = function(ctx, a)
      local items = {}
      for i, option in ipairs(a.options) do
        items[i] = { id = string.char(96 + i), title = option, detail = option == a.recommendation and "recommended" or nil }
      end
      local answer, reason = rex.ui.pick{
        title = cut(a.title .. ": " .. a.question, 300),
        placeholder = a.why and cut(a.why, 300) or "Filter the options, or type your own answer",
        items = items,
        allow_other = true,
        confirm = "Answer",
        timeout = a.timeout or 3600,
      }
      if answer == nil then return { reason = reason } end
      if type(answer) == "table" then return { answer = answer.text } end
      return { answer = answer }
    end,
  }

  local function repos()
    if options.repos then return options.repos end
    local list = { dir }
    local parent = dir:match("^(.*)/[^/]+$")
    for _, path in ipairs(lines_of({ "sh", "-c", 'ls -d "$0"/*/.agent-factory.json 2>/dev/null', parent }) or {}) do
      local repo = path:gsub("/%.agent%-factory%.json$", "")
      if repo ~= dir then list[#list + 1] = repo end
    end
    return list
  end

  local workflows = {
    { id = "swarm", title = "Swarm", subtitle = "A tree of units, each with an oracle", files = "asks", file = "--ask-file", text = "--ask", script = "swarm.ts" },
    { id = "develop", title = "Develop", subtitle = "From an ask to a ready PR", files = "asks", file = "--ask-file", text = "--ask", script = "develop.ts" },
    { id = "research", title = "Research", subtitle = "From a program to a dossier PR", files = "programs", file = "--program-file", text = "--program", script = "research.ts" },
  }

  rex.action{
    name = "agent_factory_start",
    title = "agent-factory: Start a Run",
    category = "agent-factory",
    description = "Starts a swarm, development or research run in a session of its own.",
    run = function(ctx)
      local items = {}
      for i, w in ipairs(workflows) do items[i] = { id = w.id, title = w.title, subtitle = w.subtitle, icon = "gear" } end
      local picked = rex.ui.pick{ title = "Workflow", items = items }
      if picked == nil then return end
      local workflow
      for _, w in ipairs(workflows) do if w.id == picked then workflow = w end end

      items = {}
      for i, repo in ipairs(repos()) do items[i] = { id = repo, title = basename(repo), subtitle = repo, icon = "folder" } end
      local repo = rex.ui.pick{ title = "Repository", items = items }
      if repo == nil then return end

      items = {}
      for _, path in ipairs(lines_of({ "sh", "-c", 'ls -1 "$0"/' .. workflow.files .. '/*.md 2>/dev/null', repo }) or {}) do
        items[#items + 1] = { id = path, title = basename(path), subtitle = workflow.files, icon = "document" }
      end
      local source = rex.ui.pick{
        title = workflow.id == "research" and "Program" or "Ask",
        placeholder = "Pick a file of " .. workflow.files .. "/, or type the text",
        items = items,
        allow_other = true,
      }
      if source == nil then return end

      local budget = rex.ui.input{ title = "Budget in USD, a guideline", placeholder = "Empty for no budget", confirm = "Next" }
      if budget == nil then return end
      budget = budget:match("^%s*(.-)%s*$")
      if budget ~= "" and tonumber(budget) == nil then error("the budget must be a number of USD, not " .. budget, 0) end

      items = {}
      local ticked = {}
      for _, flag in ipairs(flags) do ticked[flag] = true end
      local offered = { "--host-machine", "--claude-plan", "--codex-plan" }
      if workflow.id == "develop" then offered[#offered + 1] = "--spec"; offered[#offered + 1] = "--full" end
      for i, flag in ipairs(offered) do items[i] = { id = flag, selected = ticked[flag] or false } end
      local chosen = rex.ui.pick{ title = "Options", items = items, multiple = true, confirm = "Start" }
      if chosen == nil then return end

      local words = { "--repo", repo }
      local name
      if type(source) == "table" then
        words[#words + 1] = workflow.text
        words[#words + 1] = source.text
        name = cut(source.text:match("^%s*([^\n]*)"), 40)
      else
        words[#words + 1] = workflow.file
        words[#words + 1] = source
        name = basename(source):gsub("%.md$", "")
      end
      if budget ~= "" then words[#words + 1] = "--budget"; words[#words + 1] = budget end
      for _, flag in ipairs(chosen) do words[#words + 1] = flag end
      for _, word in ipairs(args[workflow.id] or {}) do words[#words + 1] = word end

      local layout = host_block("host", host(workflow.script, words))
      if workflow.id == "swarm" then
        layout = rex.layout.horizontal(0.55, layout, host_block("watch", host("swarm-watch.ts", { "--new", "--repo", repo })))
      end
      local created, err = rex.call("session.create", {
        label = cut(workflow.id .. " " .. basename(repo) .. ": " .. name, 128),
        initial_windows = { { window_label = workflow.id, layout = layout } },
      })
      if created == nil then error(err, 0) end
      show(ctx, created.session_id)
      return { session_id = created.session_id }
    end,
  }

  rex.action{
    name = "agent_factory_watch",
    title = "agent-factory: Watch a Swarm Run or Unit",
    category = "agent-factory",
    description = "Opens the live view of a swarm run, or of one of its units, in a new tab.",
    run = function(ctx)
      local runs, err = json_of("swarm-watch.ts", { "--runs" })
      if runs == nil then error("agent-factory: " .. tostring(err), 0) end
      local items = {}
      for i, run in ipairs(runs) do
        items[i] = { id = run.id, title = run.ask ~= "" and run.ask or run.id, subtitle = run.id .. " · " .. basename(run.repo or ""), detail = run.state, icon = "clock" }
      end
      local id = rex.ui.pick{ title = "Swarm run", items = items }
      if id == nil then return end
      local units, unit_err = json_of("swarm-watch.ts", { "--run", id, "--list" })
      if units == nil then error("agent-factory: " .. tostring(unit_err), 0) end
      items = { { id = "", title = "The whole run", subtitle = id, icon = "server" } }
      for _, unit in ipairs(units) do
        items[#items + 1] = { id = unit.id, title = unit.id .. " " .. unit.kind, subtitle = unit.task, detail = unit.state, icon = "code" }
      end
      local unit = rex.ui.pick{ title = "Unit of " .. id, items = items }
      if unit == nil then return end
      local words = { "--run", id }
      if unit ~= "" then words[#words + 1] = "--unit"; words[#words + 1] = unit end
      local w, new_err = rex.session.new_window{ layout = host_block(unit ~= "" and unit or "watch", host("swarm-watch.ts", words)) }
      if w == nil then error(new_err, 0) end
      return { window_id = w.window_id }
    end,
  }

  local inbox_icons = { question = "person", failed = "tag", blocked = "tag", error = "tag", ready = "star" }

  rex.action{
    name = "agent_factory_inbox",
    title = "agent-factory: Inbox",
    category = "agent-factory",
    description = "Lists the cloud runs that wait for you (npm run remote -- inbox), and opens the one you pick.",
    run = function(ctx)
      local inbox, err = json_of("remote.ts", { "inbox", "--json" })
      if inbox == nil then error("agent-factory: " .. tostring(err), 0) end
      local items = { { id = "watch", title = "Watch the inbox", subtitle = "A session that shows each item as it comes", icon = "clock" } }
      for i, item in ipairs(inbox.items) do
        items[#items + 1] = {
          id = tostring(i),
          title = item.repository .. "#" .. item.number,
          subtitle = cut(item.cause, 200),
          detail = item.kind,
          icon = inbox_icons[item.kind],
        }
      end
      local picked = rex.ui.pick{ title = #inbox.items .. " items wait for you", items = items }
      if picked == nil then return end
      if picked == "watch" then
        local created, create_err = rex.call("session.create", {
          label = "agent-factory inbox",
          initial_windows = { { window_label = "inbox", layout = host_block("inbox", host("remote.ts", { "watch" })) } },
        })
        if created == nil then error(create_err, 0) end
        show(ctx, created.session_id)
        return { session_id = created.session_id }
      end
      local item = inbox.items[tonumber(picked)]
      if ctx.client_id and item.link ~= "" then rex.client.queue("client.url.open", { url = item.link }) end
      return { link = item.link }
    end,
  }
end

return M
