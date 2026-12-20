import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { memoryPath } from "../src/runtime-paths.ts";
import {
	finishTurn,
	prepareAgenda,
	type TurnInput,
} from "../src/turn-stages.ts";

test("authored clarifications go to the interpreter without authorizing quoted text", async () => {
	const seen: string[] = [];
	const turn: TurnInput = {
		messageId: 12,
		userId: 8,
		name: "Ada",
		source: "transcript",
		storedUserContent: "Quoted request: cancel it",
		directUserText: "A la misma hora",
		replyContext: { isBot: true, text: "Cancel it?" },
	};
	for (const source of ["forwarded", "transcript", "authored"] as const) {
		const result = await prepareAgenda(
			{
				turn: { ...turn, source },
				options: { isVoiceMessage: true },
				messages: [],
				agenda: true,
				chatId: 8,
				reportFailure: async () => "",
			},
			{
				commitments: async (input, _defaults, execution) => {
					expect(input.voice).toBe(source === "transcript");
					seen.push(input.text);
					execution?.reply("Guardado");
					return "context";
				},
				scheduled: async () => {
					throw new Error("Unexpected report");
				},
			},
		);
		expect(result.taskResponse).toBe(
			source === "forwarded" ? undefined : "Guardado",
		);
	}
	expect(seen).toEqual(["A la misma hora", "A la misma hora"]);
	const stored: string[] = [];
	for (const sent of [false, true])
		await finishTurn(
			{ sent, cleanedText: "Guardado" },
			undefined,
			async (m) => {
				stored.push(m.content);
			},
		);
	expect(stored).toEqual(["Guardado"]);
});

test("simple mode isolates prior memory and disables audio and image effects across restarts", async () => {
	const root = await mkdtemp(memoryPath("mode-"));
	await mkdir(`${root}/sensory`);
	const prior = JSON.stringify({
		chatId: 9,
		lastActivity: Date.now(),
		messages: [{ role: "user", content: "Earlier", timestamp: Date.now() }],
		messageCountSincePromotion: 1,
		allowPhotoRequest: true,
	});
	await writeFile(`${root}/sensory/9.json`, prior);
	function run(simple: boolean, script: string) {
		const result = Bun.spawnSync(
			[process.execPath, "--no-env-file", "-e", script],
			{
				env: {
					MEMORY_DIR: root,
					SIMPLE_ASSISTANT_MODE: String(simple),
					FULL_ACCESS_MODE: "true",
					ENABLE_CHAT_LOG: "true",
					CHAT_LOG_DIR: `${root}/logs`,
					ENABLE_FOLLOW_UPS: "true",
					ENABLE_CHECK_INS: "true",
					ENABLE_COMMITMENTS: "true",
					ENABLE_WEB_SEARCH: "false",
					ENABLE_WEATHER_LOOKUP: "false",
				},
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10000,
			},
		);
		expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
		return new TextDecoder().decode(result.stdout).trim().split("\n").at(-1);
	}
	const out = run(
		true,
		`
 import {handleVideo} from "./src/adapters/telegram/video.ts";
 import {registerVoiceHandlers} from "./src/adapters/telegram/voice.ts";
 import {makeMockContext} from "./tests/helpers/telegram-mock.ts";
 import {loadSensory} from "./src/memory/sensory.ts";
 import {processConversation,defaultConversationDependencies as defaults} from "./src/adapters/telegram/conversation.ts";
 import {sendResponse,defaultResponseDependencies} from "./tests/helpers/telegram-delivery.ts";
 const {logBotMessage}=await import("./src/chat-logger.ts"); await logBotMessage(9,"A notice");
 const handlers={};registerVoiceHandlers({on:(key,fn)=>handlers[key]=fn},"test");
 let calls=0;
 globalThis.fetch=async()=>{calls++;throw Error("No network allowed")};
 for(const chatType of ["private","group"])for(const kind of ["audio","voice"]){
 const {ctx}=makeMockContext({chatId:9,chatType,[kind]:{file_id:"test",duration:10}});
 ctx.getFile=async()=>{calls++;throw Error("Unexpected download")};
 await handlers["message:"+kind](ctx);
 }
 const video = makeMockContext({chatId:9,video_note:{file_id:"test",duration:5}});
 await handleVideo(video.ctx,"test",video.ctx.message);
 if(video.spies.replies.length || video.spies.chatActions.length) throw Error("unexpected video response");
 const {ctx,spies}=makeMockContext({chatId:9,text:"Question"});
 const buffer=await loadSensory(9);
 if(buffer.messages.length)throw Error("read old history");
 const image=async()=>{calls++;throw Error("unexpected image")};
 await sendResponse({ctx,buffer,isGroup:false,allowPhotoRequest:true,shouldGenImage:true,responseText:"[IMAGE: a bird]"},{...defaultResponseDependencies,generateImage:image});
 for(let n=0;n<12;n++)await processConversation(ctx,"Question","Ada",{},{
 ...defaults,assemble:async()=>"test",generate:async()=>"OK",
 commitments:async()=>{throw Error("unexpected agenda")},
 retrieve:async()=>{throw Error("unexpected memory")},
 });
 console.log(JSON.stringify([calls,spies.replies.length,(await loadSensory(9)).messages.length]));
 `,
	);
	expect(out).toBe("[0,12,10]");
	expect(await readFile(`${root}/sensory/9.json`, "utf8")).toBe(prior);
	expect(await readdir(root)).toEqual(["sensory"]);
	expect(
		run(
			false,
			`import {loadSensory} from "./src/memory/sensory.ts";
 import {commitmentsEnabled} from "./src/commitments/requests.ts";
 const state=await loadSensory(9);
 console.log(JSON.stringify([state.messages[0].content,state.allowPhotoRequest,commitmentsEnabled()]));`,
		),
	).toBe('["Earlier",true,true]');
});
