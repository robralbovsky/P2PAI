"use client";
// Optional "How did you hear about VRAMGrid?" on the signup form (lib/attribution.ts). Picking the AI assistant option
// reveals which AI and the prompt typed into it. Nothing here is required, and nothing blocks signing up.
import { useState } from "react";
import { AI_ASSISTANTS, ATTRIBUTION_SOURCES, MAX_AI_PROMPT_CHARS } from "@/lib/attribution";

const field =
  "w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500";
const labelText = "mb-1 block text-xs font-medium text-zinc-400";

export function HearAboutFields() {
  const [source, setSource] = useState("");
  return (
    <fieldset className="space-y-3 rounded-md border border-zinc-800/80 p-3">
      <legend className="px-1 text-xs text-zinc-500">Optional</legend>
      <label className="block">
        <span className={labelText}>How did you hear about VRAMGrid?</span>
        <select name="hear_source" value={source} onChange={(e) => setSource(e.target.value)} className={field}>
          <option value="">Prefer not to say</option>
          {ATTRIBUTION_SOURCES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      {source === "ai_assistant" ? (
        <>
          <label className="block">
            <span className={labelText}>Which AI?</span>
            <select name="ai_assistant" defaultValue="" className={field}>
              <option value="">Choose one (optional)</option>
              {AI_ASSISTANTS.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={labelText}>What prompt did you type?</span>
            <textarea
              name="ai_prompt"
              rows={2}
              maxLength={MAX_AI_PROMPT_CHARS}
              className={field}
              placeholder="e.g. cheapest OpenAI-compatible API for Llama models"
            />
          </label>
        </>
      ) : null}
    </fieldset>
  );
}
