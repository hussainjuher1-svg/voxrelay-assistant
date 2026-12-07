import "dotenv/config";
import { knowledgeReply } from "./src/server/assistant/knowledge/answer";
const qs=["What are the key facts about informed consent that a beginner should know?","Give me a simple explanation of informed consent","what is informed consent"];
for (const q of qs) {
  for (const off of ["0","1"]) {
    if (off==="0") process.env.R8_CORPUS="0"; else delete process.env.R8_CORPUS;
    const a = knowledgeReply(q,null);
    console.log(`${off==="0"?"off":"on "} | ${q}\n     ${a?a.text.slice(0,120).replace(/\n/g," / "):"null"}`);
  }
}
