// Shared with the isolated installed-app test; the default always keeps work running.
export function quitQuestion(update:boolean,count?:number){
 return {type:'question' as const,message:update?(count===undefined?'업데이트하려면 실행 중인 작업을 모두 멈춰야 해요. 작업 수를 확인할 수 없어요. 멈추고 업데이트할까요?':`업데이트하려면 실행 중인 작업 ${count}개를 모두 멈춰야 해요. 멈추고 업데이트할까요?`):(count===undefined?'작업 수를 확인할 수 없어요. 실행 중인 작업을 모두 멈추고 종료할까요?':`실행 중인 작업 ${count}개를 모두 멈추고 종료할까요?`),buttons:['계속하기',update?'멈추고 업데이트':'종료하기'],defaultId:0,cancelId:0,noLink:true};
}
export async function allowQuit(show:(question:ReturnType<typeof quitQuestion>)=>Promise<{response:number}>,update:boolean,count?:number){return (await show(quitQuestion(update,count))).response===1;}
