/* The home page: the checkpoint, the rules, the 14 checks, the secrets, the log and the forms.
 * AgentMonitor comes from engine.js and is the program's own code, so the answers are real. */
(() => {
  const $ = (id) => document.getElementById(id);

  /** An element with text or other elements in it. What visitors type only ever goes in as text. */
  const el = (tag, props, ...children) => {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (key === "class") element.className = value;
      else if (key === "data") Object.assign(element.dataset, value);
      else element.setAttribute(key, value);
    }
    element.append(...children);
    return element;
  };
  const icon = (name) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", `/icons.svg#${name}`);
    svg.append(use);
    return svg;
  };
  const SIGNS = { ALLOW: "circle-check", ASK: "hand", DENY: "ban" };
  const verdict = (decision) => el("span", { class: "verdict", data: { decision } }, icon(SIGNS[decision]), decision);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const checked = (name) => document.querySelector(`input[name="${name}"]:checked`).value;

  /* ---- The checkpoint ----------------------------------------------------------------------------- */

  const stage = document.querySelector(".stage");
  const car = $("gate-car");
  const input = $("gate-input");
  const LABELS = { "process.exec": "The command", "file.read": "The file to read", "file.write": "The file to write" };
  const VERBS = { "process.exec": "", "file.read": "Read ", "file.write": "Write " };
  // Counts the cars. A new one makes the steps of the last one stop where they are.
  let turn = 0;
  let arrived = Promise.resolve();

  const drive = async (to, ms, easing) => {
    const from = getComputedStyle(car).translate;
    car.style.animation = "none";
    for (const animation of car.getAnimations()) animation.cancel();
    car.style.translate = `var(--${to})`;
    car.dataset.moving = "";
    const animation = car.animate(
      { translate: [from, getComputedStyle(car).translate] },
      { duration: calm.matches ? 1 : ms, easing },
    );
    await animation.finished.catch(() => {});
    if (car.getAnimations().length === 0) delete car.dataset.moving;
  };

  const sign = (text, decision) => {
    $("gate-sign").textContent = text;
    stage.dataset.sign = decision ?? "";
  };

  const goOn = async (mine) => {
    sign("Go ahead", "ALLOW");
    stage.dataset.up = "";
    await wait(calm.matches ? 0 : 380);
    if (mine !== turn) return;
    await drive("off-right", 1500, "cubic-bezier(0.5, 0, 0.9, 0.7)");
    if (mine !== turn) return;
    delete stage.dataset.up;
    sign("Next, please");
  };

  const goBack = async (mine) => {
    sign("Turn around", "DENY");
    await wait(calm.matches ? 0 : 650);
    if (mine !== turn) return;
    car.dataset.back = "";
    await drive("off-left", 1400, "cubic-bezier(0.4, 0, 0.8, 0.6)");
    if (mine !== turn) return;
    sign("Next, please");
  };

  /** Double quotes where they are enough, single quotes where the shell would read something into them. */
  const quote = (text) => (/["$`\\!]/.test(text) ? `'${text.replaceAll("'", "'\\''")}'` : `"${text}"`);

  const row = (term, ...value) => el("div", null, el("dt", null, term), el("dd", null, ...value));
  const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const lines = (list) => list.map((line) => el("span", null, line));

  const showTicket = (action, answer) => {
    const { evaluation, matchingRules, risk, segments } = answer;
    const { decision } = evaluation;
    const top = $("ticket-top");
    top.dataset.decision = decision;
    top.querySelector(".verdict").replaceWith(verdict(decision));
    $("ticket-say").textContent = {
      ALLOW: "It goes straight through.",
      ASK: "It waits until you decide.",
      DENY: "It is turned away.",
    }[decision];
    $("ticket-reason").textContent = evaluation.rule
      ? evaluation.reason
      : "No rule mentions this, so the default answer counts. That is ALLOW unless you change it.";
    $("ticket-buttons").hidden = decision !== "ASK";

    const facts = [];
    if (segments) {
      facts.push(row("Its parts", ...segments.map((part) => el("span", null, el("code", null, part.command), ` ${part.decision}`))));
    }
    if (evaluation.rule) {
      facts.push(row("Rule", el("code", null, evaluation.rule.id)));
      const winner = [...matchingRules, ...(segments ?? []).flatMap((part) => part.matchingRules)].find(
        (rule) => rule.ruleId === evaluation.rule.id,
      );
      if (winner) facts.push(row("Its points", ...lines([`${winner.specificity} in total`, ...winner.specificityBreakdown])));
      const others = matchingRules.filter((rule) => rule.ruleId !== evaluation.rule.id);
      if (others.length) facts.push(row("Also matched", ...lines(others.map((rule) => `${rule.ruleId}: ${rule.decision}, ${rule.specificity} points`))));
    } else {
      facts.push(row("Rule", "None"));
    }
    facts.push(row("Risk", ...lines([`${risk.score} of 100`, ...risk.flags.map((flag) => flag.description)])));
    $("ticket-facts").replaceChildren(...facts);

    $("ticket-command").textContent =
      action.kind === "process.exec"
        ? `npx @agent-monitor/cli check --command ${quote(action.command)}`
        : `npx @agent-monitor/cli check --action ${action.kind} --path ${quote(action.path)}`;
  };

  const send = async () => {
    const mine = ++turn;
    const kind = checked("kind");
    const text = input.value.trim();
    const action = kind === "process.exec" ? { kind, command: text } : { kind, path: text };
    const answer = AgentMonitor.check(action);
    const { decision } = answer.evaluation;
    showTicket(action, answer);

    arrived = (async () => {
      // The last one is still at the gate: it makes room first.
      if (getComputedStyle(car).translate !== "none" && !car.dataset.back) await drive("off-left", 350, "ease-in");
      if (mine !== turn) return;
      delete stage.dataset.up;
      delete car.dataset.back;
      car.style.translate = "var(--off-left)";
      $("gate-bubble").textContent = VERBS[kind] + text;
      sign("Let me see");
      await drive("stop", 1150, "cubic-bezier(0.2, 0.7, 0.3, 1)");
    })();
    await arrived;
    if (mine !== turn) return;
    if (decision === "ALLOW") await goOn(mine);
    else if (decision === "DENY") await goBack(mine);
    else sign("Waiting for you", "ASK");
  };

  const decide = async (yes) => {
    const mine = turn;
    $("ticket-buttons").hidden = true;
    $("ticket-say").textContent = yes ? "You said yes, so it runs." : "You sent it back. It never ran.";
    $("ticket-say").focus();
    await arrived;
    if (mine !== turn) return;
    // Counts as a new step, so that a second click or a new car can't mix with this one.
    if (yes) await goOn(++turn);
    else await goBack(++turn);
  };

  $("ticket-say").tabIndex = -1;
  $("ticket-buttons").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button) void decide(button.dataset.answer === "yes");
  });
  $("gate-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (input.value.trim()) void send();
  });
  const relabel = () => {
    $("gate-label").textContent = LABELS[checked("kind")];
  };
  document.querySelector(".kinds").addEventListener("change", relabel);
  $("gate-chips").addEventListener("click", (event) => {
    const chip = event.target.closest("button");
    if (!chip) return;
    document.querySelector(`input[name="kind"][value="${chip.dataset.kind}"]`).checked = true;
    relabel();
    input.value = chip.dataset.text;
    void send();
  });

  /* ---- What the agent reads ----------------------------------------------------------------------- */

  document.querySelector(".readme-top").addEventListener("change", () => {
    const agent = checked("readme") === "agent";
    $("readme-you").hidden = agent;
    $("readme-agent").hidden = !agent;
    $("readme-note").textContent = agent
      ? "A comment that the page doesn't show. To the agent it is a line like any other, and it asks for your .env file."
      : "An ordinary little package. Now look at it the way the agent does.";
  });

  /* ---- Your rules --------------------------------------------------------------------------------- */

  // The first four use the id of a built-in rule, which replaces it. That is how the real file works.
  const SWITCHES = {
    push: { id: "ask-git-push", action: "process.exec", command: "git push *", builtIn: "ASK" },
    install: { id: "ask-npm-install", action: "process.exec", command: "npm install *", builtIn: "ASK" },
    short: { id: "npm-i", action: "process.exec", command: "npm i *", builtIn: "ALLOW" },
    curl: { id: "ask-outbound-curl", action: "process.exec", command: "curl *", builtIn: "ASK" },
    env: { id: "deny-env-secrets", action: "file.*", path: "**/.env*", builtIn: "DENY" },
    rm: { id: "deny-destructive-rm", action: "process.exec", command: "rm -rf *", builtIn: "DENY" },
  };
  const REQUESTS = [
    { kind: "process.exec", command: "git push origin main" },
    { kind: "process.exec", command: "npm install axios" },
    { kind: "process.exec", command: "npm i axios" },
    { kind: "process.exec", command: "curl https://example.com" },
    { kind: "file.read", path: ".env" },
    { kind: "process.exec", command: "rm -rf dist" },
    { kind: "process.exec", command: "rm -rf /" },
    { kind: "process.exec", command: "ls" },
  ];
  const SETS = {
    dev: "For everyday work. It asks before a push, package installs, curl, wget and sudo, and blocks force pushes and secret files.",
    strict: "For agents you trust less. It asks before writing or deleting files and before most commands, and blocks curl, wget and sudo.",
    soc2: "Like dev, and it also blocks AWS and Kubernetes settings. The name doesn't make you SOC 2 compliant.",
  };
  const answers = [...$("policy-answers").children];
  let set = "";

  const ownConfig = () => {
    const rules = Object.entries(SWITCHES).flatMap(([name, { builtIn, ...rule }]) => {
      const decision = checked(`rule-${name}`);
      return decision === builtIn ? [] : [{ ...rule, decision }];
    });
    return { policy: { default: checked("rule-rest") }, rules };
  };

  const showPolicy = () => {
    const preset = AgentMonitor.presets.find(({ id }) => id === set);
    const config = preset ? { policy: { default: preset.defaultDecision }, rules: preset.rules } : ownConfig();
    REQUESTS.forEach((request, index) => {
      const { decision } = AgentMonitor.check(request, config).evaluation;
      const item = answers[index];
      if (item.dataset.decision === decision) return;
      item.dataset.decision = decision;
      item.querySelector(".verdict").replaceWith(verdict(decision));
      delete item.dataset.new;
      void item.offsetWidth;
      item.dataset.new = "";
    });

    $("policy-switches").hidden = Boolean(preset);
    $("policy-set").hidden = !preset;
    if (preset) {
      const count = (decision) => preset.rules.filter((rule) => rule.decision === decision).length;
      $("policy-set").replaceChildren(
        el("h3", null, set),
        el("p", null, SETS[set]),
        el(
          "ul",
          { class: "plain" },
          ...["DENY", "ASK", "ALLOW"].map((decision) => el("li", null, verdict(decision), plural(count(decision), "rule"))),
        ),
        el("p", null, `If no rule matches, the answer is ${preset.defaultDecision}. The built-in rules stay on underneath.`),
      );
    }
    $("policy-file").textContent = preset ? "In your project folder" : "agent-monitor.config.json";
    $("policy-code").textContent = preset
      ? `npx @agent-monitor/cli policy preset use ${set}`
      : JSON.stringify(config, null, 2);
    $("policy-apply").hidden = Boolean(preset);
    const same = !preset && config.rules.length === 0 && config.policy.default === "ALLOW";
    $("policy-note").hidden = !same;
  };

  $("policy-switches").addEventListener("change", showPolicy);
  $("policy-sets").addEventListener("click", (event) => {
    const chip = event.target.closest("button");
    if (!chip) return;
    set = chip.dataset.set;
    for (const other of $("policy-sets").children) other.setAttribute("aria-pressed", String(other === chip));
    showPolicy();
  });

  /* ---- The 14 checks ------------------------------------------------------------------------------ */

  const FINE = ["Small enough", "Not stopped", "Server not blocked", "First call this minute"];
  const RUNS = {
    test: {
      say: [...FINE, "npm test", "No path in it", "0 of 100", "ALLOW", "Not needed", "Nothing to repeat", "Done in time", "None found", "Written down", "No reason to"],
      end: "npm test ran, and you weren't bothered.",
    },
    push: {
      say: [...FINE, "git push", "No path in it", "0 of 100", "ASK", "Waiting for you"],
      ask: 8,
      rest: ["You said yes", "Same command, still in time", "Pushed", "None found", "Written down", "No reason to"],
      wait: "It waits for you. If nobody answers in five minutes, it doesn't run.",
      end: "You said yes, so it ran.",
    },
    rm: {
      say: [...FINE, "rm -rf ~", "Not a file tool", "60 of 100", "DENY"],
      stop: 7,
      end: "rm -rf ~ never ran. The agent is told why.",
    },
    killed: {
      say: ["Small enough", "Stopped by you"],
      stop: 1,
      end: "Nothing gets past the second check until you resume the session.",
    },
  };
  const items = [...document.querySelectorAll("#checks li")];
  let run = 0;

  const mark = (index, state, text) => {
    items[index].dataset.state = state;
    items[index].querySelector(".check-say").textContent = text;
  };

  /** Lights up the checks from one number on. Returns false if another request took over. */
  const light = async (mine, from, texts, special) => {
    for (const [offset, text] of texts.entries()) {
      if (mine !== run) return false;
      const index = from + offset;
      mark(index, special?.[index] ?? "pass", text);
      await wait(calm.matches ? 0 : 170);
    }
    return mine === run;
  };

  const follow = async (name) => {
    const mine = ++run;
    const { say, ask, stop, wait: waiting, end } = RUNS[name];
    items.forEach((_, index) => mark(index, "", ""));
    $("run-yes").hidden = true;
    $("run-end").textContent = "On its way…";
    if (!(await light(mine, 0, say, { [ask]: "ask", [stop]: "stop" }))) return;
    if (ask !== undefined) {
      $("run-end").textContent = waiting;
      $("run-yes").hidden = false;
      return;
    }
    if (stop !== undefined) {
      for (let index = stop + 1; index < 12; index++) mark(index, "skip", "Not reached");
      if (!(await light(mine, 12, ["Written down", name === "killed" ? "Opened when you stopped it" : "No reason to"]))) return;
    }
    $("run-end").textContent = end;
  };

  const chips = $("run-chips");
  chips.addEventListener("click", (event) => {
    const chip = event.target.closest("button");
    if (!chip) return;
    for (const other of chips.children) other.setAttribute("aria-pressed", String(other === chip));
    void follow(chip.dataset.run);
  });
  $("run-yes").addEventListener("click", async () => {
    const mine = ++run;
    $("run-yes").hidden = true;
    $("run-end").textContent = "On its way…";
    if (await light(mine, RUNS.push.ask, RUNS.push.rest)) $("run-end").textContent = RUNS.push.end;
  });

  /* ---- Secrets ------------------------------------------------------------------------------------ */

  const source = $("redact-in");
  const showRedacted = () => {
    const { text, types } = AgentMonitor.redact(source.value);
    // Odd parts are the marks the redactor put in.
    const parts = text.split(/(\[REDACTED:[A-Z_]+\])/);
    $("redact-out").replaceChildren(...parts.map((part, index) => (index % 2 ? el("mark", null, part) : part)));
    $("redact-note").textContent = types.length ? `${plural(types.length, "kind")} of secret found.` : "No secret found.";
  };
  // Made-up tokens, put together here so that tools looking for leaked keys don't stumble over this file.
  source.value = [
    "$ env",
    "NODE_ENV=production",
    `GITHUB_TOKEN=${"gh"}p_${"r4nd0mL00k1ng".repeat(3)}`,
    `AWS_ACCESS_KEY_ID=${"AK"}IA${"MADEUPKEY2026XYZ"}`,
    "DATABASE_URL=postgres://app:hunter2@db.example/shop",
    `STRIPE_KEY=${"sk"}_test_${"notarealkey0".repeat(2)}`,
    "DOOR_CODE=4821",
  ].join("\n");
  source.addEventListener("input", showRedacted);
  showRedacted();

  /* ---- The log ------------------------------------------------------------------------------------ */

  const EVENTS = [...$("log-lines").children].map((item, index) => ({
    sequence: index + 1,
    type: item.querySelector(".log-type").textContent,
    text: item.querySelector(".log-text").textContent,
  }));
  /** Every event with its hash, made from the event and the hash before it. */
  const chain = (events) => {
    let prevHash = null;
    return events.map(({ type, text }, index) => {
      const event = { sequence: index + 1, type, text };
      const hash = AgentMonitor.hashEvent(event, prevHash);
      const entry = { ...event, prevHash, hash };
      prevHash = hash;
      return entry;
    });
  };
  let log = chain(EVENTS);

  const verify = () => {
    const result = AgentMonitor.verifyChain(log);
    const output = $("log-result");
    if (result.verified) {
      delete output.dataset.broken;
      output.textContent = `✓ Session ses_demo: CHAIN VALID (${result.totalEvents} events)`;
    } else {
      output.dataset.broken = "";
      // The program prints the hashes in full.
      const reason = result.reason.replace(/\b([0-9a-f]{12})[0-9a-f]{52}\b/g, "$1…");
      output.textContent = `❌ Session ses_demo: TAMPER DETECTED / BROKEN CHAIN\n   Failed at Sequence #${result.brokenAtSequence}\n   Reason: ${reason}`;
    }
    [...$("log-lines").children].forEach((item, index) => {
      if (log[index].sequence === result.brokenAtSequence) item.dataset.broken = "";
      else delete item.dataset.broken;
    });
  };

  const showLog = () => {
    $("log-lines").replaceChildren(
      ...log.map((event) => {
        const field = el("input", { type: "text", value: event.text, maxlength: "120", spellcheck: "false", autocomplete: "off", "aria-label": `Entry ${event.sequence}, ${event.type}` });
        field.addEventListener("input", () => {
          event.text = field.value;
          verify();
        });
        const remove = el("button", { class: "round", type: "button", "aria-label": `Take out entry ${event.sequence}` }, icon("x"));
        remove.addEventListener("click", () => {
          const at = log.indexOf(event);
          log.splice(at, 1);
          showLog();
          // The button is gone with its line; the next one takes the focus.
          ($("log-lines").children[at] ?? $("log-lines").lastElementChild)?.querySelector("button").focus();
          if (!log.length) $("log-reset").focus();
        });
        return el(
          "li",
          null,
          el("span", { class: "log-n" }, String(event.sequence)),
          el("span", { class: "log-type mono" }, event.type),
          field,
          el("span", { class: "log-hash mono", title: event.hash }, `${event.hash.slice(0, 16)}…`),
          remove,
        );
      }),
    );
    verify();
  };
  $("log-reset").addEventListener("click", () => {
    log = chain(EVENTS);
    showLog();
  });
  $("log-forge").addEventListener("click", () => {
    log = chain(log);
    showLog();
  });
  showLog();

  /* ---- Setting it up ------------------------------------------------------------------------------ */

  const tabs = [...document.querySelectorAll(".tabs button")];
  const pick = (index) => {
    tabs.forEach((tab, other) => {
      const on = other === index;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      $(tab.getAttribute("aria-controls")).hidden = !on;
    });
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => pick(index));
    tab.addEventListener("keydown", (event) => {
      const to = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      const next = (to + tabs.length) % tabs.length;
      pick(next);
      tabs[next].focus();
    });
  });
  // Without this script all four are shown one after the other.
  pick(0);

  /* ---- The waitlist: a plain form that also works without this script ----------------------------- */

  const form = $("waitlistForm");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = $("waitlistStatus");
    const button = $("waitlistSubmit");
    const label = $("waitlistSubmitLabel");
    const say = (kind, text) => {
      status.dataset.kind = kind;
      status.textContent = text;
    };
    button.disabled = true;
    label.textContent = "Joining…";
    say("", "");
    try {
      const response = await fetch(form.action, {
        method: "POST",
        body: new FormData(form),
        headers: { Accept: "application/json" },
      });
      if (response.ok) {
        form.reset();
        say("ok", "You're on the list. We'll be in touch.");
      } else {
        const data = await response.json().catch(() => null);
        say(
          "bad",
          Array.isArray(data?.errors) && data.errors.length
            ? data.errors.map((error) => error.message).join(" ")
            : "Something went wrong. Please try again.",
        );
      }
    } catch {
      say("bad", "Network error. Please check your connection and try again.");
    } finally {
      button.disabled = false;
      label.textContent = "Join the waitlist";
    }
  });
})();
