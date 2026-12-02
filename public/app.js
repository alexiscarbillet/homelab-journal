const loginPanel = document.querySelector("#login-panel");
const loginForm = document.querySelector("#login-form");
const loginError = document.querySelector("#login-error");
const setupHelp = document.querySelector("#setup-help");
const journal = document.querySelector("#journal");
const userTools = document.querySelector("#user-tools");
const userName = document.querySelector("#user-name");
const accentSelect = document.querySelector("#accent-select");
const monthlyTab = document.querySelector("#monthly-tab");
const yearlyTab = document.querySelector("#yearly-tab");
const createPanel = document.querySelector("#create-panel");
const createForm = document.querySelector("#create-form");
const createError = document.querySelector("#create-error");
const pageError = document.querySelector("#page-error");
const entryList = document.querySelector("#entry-list");
const emptyState = document.querySelector("#empty-state");
const templateList = document.querySelector("#template-list");
const templateForm = document.querySelector("#template-form");
const templateError = document.querySelector("#template-error");

let user = null;
let cadence = "monthly";
let showingTrash = false;
let editingEntryId = null;
let currentTemplates = [];

function makeElement(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text) {
    node.textContent = text;
  }
  return node;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers
    }
  });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : null;
  if (!response.ok) {
    const error = new Error(body?.error ?? `Request failed (${response.status}).`);
    error.status = response.status;
    if (response.status === 401 && user && path !== "/api/login") {
      showLogin(false);
      loginError.textContent = "Your session expired. Please sign in again.";
    }
    throw error;
  }
  return body;
}

function setTheme(accent) {
  document.documentElement.dataset.accent = accent;
  accentSelect.value = accent;
}

function showLogin(showSetup) {
  user = null;
  editingEntryId = null;
  currentTemplates = [];
  entryList.replaceChildren();
  templateList.replaceChildren();
  document.querySelector("#page-error").textContent = "";
  document.querySelector("#create-panel").hidden = true;
  delete document.documentElement.dataset.accent;
  journal.hidden = true;
  userTools.hidden = true;
  userName.textContent = "";
  loginPanel.hidden = false;
  setupHelp.hidden = !showSetup;
  loginError.textContent = "";
}

async function loadCurrentUser() {
  const setup = await request("/api/setup");
  try {
    const response = await request("/api/me");
    user = response.user;
    loginPanel.hidden = true;
    journal.hidden = false;
    userTools.hidden = false;
    userName.textContent = user.username;
    setTheme(user.accent);
    await loadJournal();
  } catch (error) {
    if (error.message.includes("sign in")) {
      showLogin(setup.accountSetupRequired);
      return;
    }
    throw error;
  }
}

function periodLabel(entry) {
  const date = new Date(`${entry.periodStart}T12:00:00Z`);
  const options = entry.cadence === "monthly"
    ? { month: "long", year: "numeric", timeZone: "UTC" }
    : { year: "numeric", timeZone: "UTC" };
  return new Intl.DateTimeFormat(undefined, options).format(date);
}

function makeTextButton(label, className, handler) {
  const button = makeElement("button", `text-button ${className}`.trim(), label);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

function renderTemplate(template) {
  const item = makeElement("li", "template-item");
  const label = makeElement("span", "", template.prompt);
  const actions = makeElement("div", "template-actions");
  actions.append(
    makeTextButton("Edit", "", () => beginTemplateEdit(item, template)),
    makeTextButton("Delete", "text-button-danger", async () => {
      if (!window.confirm("Delete this prompt template? Existing entries keep their saved question.")) {
        return;
      }
      try {
        await request(`/api/templates/${encodeURIComponent(template.id)}`, { method: "DELETE" });
        await loadJournal();
      } catch (error) {
        templateError.textContent = error.message;
      }
    })
  );
  item.append(label, actions);
  return item;
}

function beginTemplateEdit(item, template) {
  const input = makeElement("input");
  input.value = template.prompt;
  input.maxLength = 300;
  input.setAttribute("aria-label", "Edit prompt");
  const actions = makeElement("div", "template-actions");
  const save = makeTextButton("Save", "", async () => {
    try {
      await request(`/api/templates/${encodeURIComponent(template.id)}`, {
        method: "PUT",
        body: JSON.stringify({ prompt: input.value })
      });
      await loadJournal();
    } catch (error) {
      templateError.textContent = error.message;
    }
  });
  const cancel = makeTextButton("Cancel", "", () => item.replaceWith(renderTemplate(template)));
  actions.append(save, cancel);
  item.replaceChildren(input, actions);
  input.focus();
}

function renderTemplates() {
  templateList.replaceChildren();
  document.querySelector("#template-heading").textContent =
    `${cadence === "monthly" ? "Monthly" : "Yearly"} prompts`;
  document.querySelector("#template-count").textContent =
    `${currentTemplates.length} ${currentTemplates.length === 1 ? "prompt" : "prompts"}`;
  if (currentTemplates.length === 0) {
    templateList.append(makeElement("li", "template-empty", "Add at least one prompt before creating an entry."));
  } else {
    for (const template of currentTemplates) {
      templateList.append(renderTemplate(template));
    }
  }
  const canCreate = currentTemplates.length > 0;
  document.querySelector("#create-toggle").disabled = !canCreate || showingTrash;
  document.querySelector("#create-submit").disabled = !canCreate;
  document.querySelector("#template-hint").textContent = canCreate
    ? "Your current prompts will be copied into this entry. Later template edits won't change saved entries."
    : "Add a prompt template above before creating this type of entry.";
}

function renderAnswer(answer, editable) {
  if (editable) {
    const label = makeElement("label", "answer-field", answer.prompt);
    const textarea = makeElement("textarea");
    textarea.value = answer.answer;
    textarea.maxLength = 20000;
    textarea.dataset.answerId = answer.id;
    label.append(textarea);
    return label;
  }

  const block = makeElement("section", "answer-block");
  block.append(makeElement("h4", "", answer.prompt));
  const response = makeElement("p", answer.answer ? "" : "answer-empty",
    answer.answer || "No reflection written yet.");
  block.append(response);
  return block;
}

function renderEntry(entry) {
  const card = makeElement("article", `entry-card${showingTrash ? " entry-trash" : ""}`);
  const heading = makeElement("div", "entry-heading");
  const titleBlock = makeElement("div");
  titleBlock.append(
    makeElement("h3", "", periodLabel(entry)),
    makeElement("p", "entry-meta", showingTrash
      ? `Moved to trash ${new Date(entry.deletedAt).toLocaleDateString()} · retained for 7 days`
      : `Updated ${new Date(entry.updatedAt).toLocaleDateString()}`)
  );
  const actions = makeElement("div", "entry-actions");
  if (showingTrash) {
    actions.append(makeTextButton("Restore entry", "", async () => {
      try {
        await request(`/api/trash/${encodeURIComponent(entry.id)}/restore`, { method: "POST" });
        await loadJournal();
      } catch (error) {
        pageError.textContent = error.message;
      }
    }));
  } else if (editingEntryId === entry.id) {
    actions.append(makeTextButton("Cancel", "", () => {
      editingEntryId = null;
      loadJournal();
    }));
  } else {
    actions.append(
      makeTextButton("Edit", "", () => {
        editingEntryId = entry.id;
        loadJournal();
      }),
      makeTextButton("Move to trash", "text-button-danger", async () => {
        if (!window.confirm("Move this entry to trash? You can restore it for seven days.")) {
          return;
        }
        try {
          await request(`/api/entries/${encodeURIComponent(entry.id)}`, { method: "DELETE" });
          await loadJournal();
        } catch (error) {
          pageError.textContent = error.message;
        }
      })
    );
  }
  heading.append(titleBlock, actions);
  card.append(heading);

  const editable = !showingTrash && editingEntryId === entry.id;
  for (const answer of entry.answers) {
    card.append(renderAnswer(answer, editable));
  }
  if (entry.answers.length === 0) {
    card.append(makeElement("p", "entry-meta", "This entry has no saved prompts."));
  }
  if (editable) {
    const actions = makeElement("div", "entry-form-actions");
    const save = makeElement("button", "button button-primary", "Save reflection");
    save.type = "button";
    save.addEventListener("click", async () => {
      const answers = [...card.querySelectorAll("textarea[data-answer-id]")].map((textarea) => ({
        id: textarea.dataset.answerId,
        answer: textarea.value
      }));
      try {
        await request(`/api/entries/${encodeURIComponent(entry.id)}`, {
          method: "PUT",
          body: JSON.stringify({ answers })
        });
        editingEntryId = null;
        await loadJournal();
      } catch (error) {
        pageError.textContent = error.message;
      }
    });
    actions.append(save);
    card.append(actions);
  }
  return card;
}

async function loadJournal() {
  if (!user) {
    return;
  }
  pageError.textContent = "";
  templateError.textContent = "";
  document.querySelector("#monthly-tab").setAttribute("aria-pressed", String(cadence === "monthly"));
  document.querySelector("#yearly-tab").setAttribute("aria-pressed", String(cadence === "yearly"));
  document.querySelector("#trash-toggle").setAttribute("aria-pressed", String(showingTrash));
  document.querySelector("#trash-toggle").textContent = showingTrash ? "Back to journal" : "Trash";
  document.querySelector("#create-toggle").hidden = showingTrash;
  document.querySelector("#template-panel").hidden = showingTrash;
  document.querySelector("#list-eyebrow").textContent = showingTrash ? "Recoverable for seven days" : "Your reflections";
  document.querySelector("#list-title").textContent = showingTrash ? "Recently deleted" :
    `${cadence === "monthly" ? "Monthly" : "Yearly"} entries`;
  document.querySelector("#page-title").textContent = showingTrash
    ? "Your journal"
    : `Your ${cadence === "monthly" ? "monthly" : "yearly"} journal`;
  try {
    const templateResponse = await request(`/api/templates?cadence=${cadence}`);
    currentTemplates = templateResponse.templates;
    renderTemplates();
    const response = await request(showingTrash
      ? "/api/trash"
      : `/api/entries?cadence=${cadence}`);
    const entries = showingTrash
      ? response.entries
      : response.entries.filter((entry) => entry.cadence === cadence);
    entryList.replaceChildren(...entries.map(renderEntry));
    document.querySelector("#entry-count").textContent =
      `${entries.length} ${entries.length === 1 ? "entry" : "entries"}`;
    emptyState.hidden = entries.length !== 0;
    document.querySelector("#empty-title").textContent = showingTrash
      ? "Your trash is clear."
      : "Your first reflection is waiting.";
    document.querySelector("#empty-copy").textContent = showingTrash
      ? "Deleted entries are permanently removed after seven days."
      : "Add prompts for this cadence, then create an entry whenever you’re ready.";
  } catch (error) {
    pageError.textContent = error.message;
    entryList.replaceChildren();
    emptyState.hidden = true;
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  const formData = new FormData(loginForm);
  try {
    await request("/api/login", {
      method: "POST",
      body: JSON.stringify({
        username: formData.get("username"),
        password: formData.get("password")
      })
    });
    loginForm.reset();
    await loadCurrentUser();
  } catch (error) {
    loginError.textContent = error.message;
  }
});

document.querySelector("#logout").addEventListener("click", async () => {
  try {
    await request("/api/logout", { method: "POST" });
    showLogin(false);
  } catch (error) {
    pageError.textContent = error.message;
  }
});

accentSelect.addEventListener("change", async () => {
  try {
    const result = await request("/api/me/accent", {
      method: "PUT",
      body: JSON.stringify({ accent: accentSelect.value })
    });
    user.accent = result.accent;
    setTheme(result.accent);
  } catch (error) {
    pageError.textContent = error.message;
    if (user) {
      setTheme(user.accent);
    }
  }
});

monthlyTab.addEventListener("click", () => {
  cadence = "monthly";
  showingTrash = false;
  editingEntryId = null;
  createPanel.hidden = true;
  loadJournal();
});
yearlyTab.addEventListener("click", () => {
  cadence = "yearly";
  showingTrash = false;
  editingEntryId = null;
  createPanel.hidden = true;
  loadJournal();
});
document.querySelector("#trash-toggle").addEventListener("click", () => {
  showingTrash = !showingTrash;
  editingEntryId = null;
  createPanel.hidden = true;
  loadJournal();
});
document.querySelector("#create-toggle").addEventListener("click", () => {
  createError.textContent = "";
  const now = new Date();
  document.querySelector("#create-heading").textContent =
    `New ${cadence === "monthly" ? "monthly" : "yearly"} entry`;
  document.querySelector("#month-label").hidden = cadence !== "monthly";
  document.querySelector("#period-month").hidden = cadence !== "monthly";
  document.querySelector("#year-label").hidden = cadence !== "yearly";
  document.querySelector("#period-year").hidden = cadence !== "yearly";
  document.querySelector("#period-month").value =
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  document.querySelector("#period-year").value = String(now.getFullYear());
  createPanel.hidden = false;
  document.querySelector("#period-month").focus();
});
document.querySelector("#close-create").addEventListener("click", () => {
  createPanel.hidden = true;
});
document.querySelector("#cancel-create").addEventListener("click", () => {
  createPanel.hidden = true;
});

createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  createError.textContent = "";
  const periodStart = cadence === "monthly"
    ? `${document.querySelector("#period-month").value}-01`
    : `${document.querySelector("#period-year").value}-01-01`;
  try {
    const result = await request("/api/entries", {
      method: "POST",
      body: JSON.stringify({ cadence, periodStart })
    });
    createPanel.hidden = true;
    editingEntryId = result.entry.id;
    await loadJournal();
  } catch (error) {
    createError.textContent = error.message;
  }
});

templateForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  templateError.textContent = "";
  const prompt = document.querySelector("#new-prompt").value;
  try {
    await request("/api/templates", {
      method: "POST",
      body: JSON.stringify({ cadence, prompt })
    });
    templateForm.reset();
    await loadJournal();
    document.querySelector("#template-panel").open = true;
  } catch (error) {
    templateError.textContent = error.message;
  }
});

loadCurrentUser().catch((error) => {
  showLogin(false);
  loginError.textContent = error.message;
});
