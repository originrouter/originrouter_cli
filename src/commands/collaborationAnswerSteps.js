// Step-by-step answers for an Agent's questions and forms. The CLI `resolve`
// command and the workspace TUI both walk the same steps, one question or
// field at a time, and both still accept a whole JSON object instead.

export function answerSteps(kind, request = {}) {
  if (kind === "questions") {
    return (request.questions || [])
      .filter((question) => !question.requires_local_entry)
      .map((question) => ({ kind: "question", item: question }));
  }
  if (kind === "form") {
    return (request.form_fields || [])
      .filter((field) => !field.requires_local_entry)
      .map((field) => ({ kind: "field", item: field }));
  }
  return [];
}

export function answerStepPrompt(step, index, total) {
  const position = total > 1 ? `(${index + 1}/${total}) ` : "";
  if (step.kind === "question") {
    const question = step.item;
    const options = (question.options || []).map((option, optionIndex) => `${optionIndex + 1}. ${option.label}`);
    const hint = options.length
      ? `${question.multiple ? "Choose one or more, comma separated" : "Choose one"}${question.allow_other !== false ? " or type an answer" : ""}`
      : "Type an answer";
    return [`${position}${question.header && question.header !== "Question" ? `${question.header}: ` : ""}${question.question || "Answer required"}`, ...options.map((line) => `  ${line}`), hint].join("\n");
  }
  const field = step.item;
  const options = (field.options || []).length ? ` [${field.options.join(" / ")}]` : "";
  const type = field.type && field.type !== "string" ? ` (${field.type})` : "";
  const optional = field.required ? "" : " — Enter to skip";
  return `${position}${field.label || field.name}${type}${options}${field.description ? ` · ${field.description}` : ""}${optional}`;
}

function optionFor(question, token) {
  const options = question.options || [];
  const value = token.trim();
  const byNumber = /^\d+$/.test(value) ? options[Number(value) - 1] : null;
  return byNumber
    || options.find((option) => option.id === value)
    || options.find((option) => String(option.label).toLowerCase() === value.toLowerCase())
    || null;
}

// Answers travel as option labels (or free text), which is what the Claude
// and Codex runtimes hand back to the model.
export function parseQuestionAnswer(question, text) {
  const reply = String(text ?? "").trim();
  if (!reply) throw new Error("Enter an answer");
  const options = question.options || [];
  if (!options.length) return [reply];
  const tokens = question.multiple ? reply.split(",").map((token) => token.trim()).filter(Boolean) : [reply];
  const values = [];
  for (const token of tokens) {
    const option = optionFor(question, token);
    if (option) values.push(String(option.label));
    else if (question.allow_other !== false) values.push(token);
    else throw new Error(`Choose one of: ${options.map((item, index) => `${index + 1}. ${item.label}`).join(", ")}`);
  }
  return [...new Set(values)];
}

export function parseFormValue(field, text) {
  const reply = String(text ?? "").trim();
  if (!reply) {
    if (field.required) throw new Error(`Enter a value for ${field.label || field.name}`);
    return undefined;
  }
  if ((field.options || []).length) {
    const match = /^\d+$/.test(reply) ? field.options[Number(reply) - 1] : field.options.find((option) => String(option).toLowerCase() === reply.toLowerCase());
    if (match == null) throw new Error(`Choose one of: ${field.options.join(", ")}`);
    return match;
  }
  if (field.type === "boolean") {
    if (/^(y|yes|true|1)$/i.test(reply)) return true;
    if (/^(n|no|false|0)$/i.test(reply)) return false;
    throw new Error(`Enter yes or no for ${field.label || field.name}`);
  }
  if (field.type === "integer" || field.type === "number") {
    const number = Number(reply);
    if (!Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number))) {
      throw new Error(`Enter ${field.type === "integer" ? "a whole number" : "a number"} for ${field.label || field.name}`);
    }
    return number;
  }
  return reply;
}

export function acceptAnswerStep(step, text, collected) {
  if (step.kind === "question") {
    return { ...collected, [step.item.id]: parseQuestionAnswer(step.item, text) };
  }
  const value = parseFormValue(step.item, text);
  return value === undefined ? collected : { ...collected, [step.item.name]: value };
}

export function responseFromAnswers(kind, collected) {
  return kind === "questions" ? { answers: collected } : { values: collected };
}

// Ask every step on a readline-style prompt (`question(text) => Promise`).
// A failed step is asked again rather than abandoning the answers so far.
export async function askAnswerSteps(prompt, kind, request, { write = (line) => console.log(line) } = {}) {
  const steps = answerSteps(kind, request);
  let collected = {};
  for (let index = 0; index < steps.length; index += 1) {
    for (;;) {
      const text = await prompt.question(`${answerStepPrompt(steps[index], index, steps.length)}\n> `);
      try {
        collected = acceptAnswerStep(steps[index], text, collected);
        break;
      } catch (error) {
        write(String(error?.message || error));
      }
    }
  }
  return responseFromAnswers(kind, collected);
}
