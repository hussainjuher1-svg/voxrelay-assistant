import "dotenv/config";
import { freshState, runDialog } from "./src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "./src/server/assistant/dialog/store";
const qs = ["What does symptom vs diagnosis mean?","What is the difference described by inflammation vs infection?","What is symptom vs diagnosis, and what is it used for?","What terminology or context should an interpreter know about symptom vs diagnosis?","What are the key facts about informed consent that a beginner should know?","Explain symptom vs diagnosis in simple English."];
let i=0;
for (const q of qs) {
  const r = await runDialog({text:q,historyUser:[q],lastAssistant:"",state:freshState(),conversationId:`00000000-0000-4000-8000-${String(i++).padStart(12,"0")}`}, {store:new MemoryBookingStore(), now:()=>new Date(2026,11,6,10,0,0), handoff:async()=>`t-${i}`} as never);
  console.log("\n>",q,"\n ", (r as any).text?.slice(0,220));
}
