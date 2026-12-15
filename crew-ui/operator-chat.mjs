// Operator chat helpers for the vendored Deep Chat component (vendor/deep-chat). Inlined into the page like
// markdown.mjs (the CSP only allows the page's own script), so every top-level name must stay unique there.
export const chatRoles = {me:'Tú', operator:'Operador', note:'Aviso'}
export const chatKind = message => message.me ? 'me' : message.note ? 'note' : 'operator'

// Stored message -> Deep Chat message. Operator replies and notices go through its Markdown renderer
// (raw HTML stays off); the user's own text is shown as typed.
export const chatMessage = message => ({role:{me:'user', operator:'ai', note:'note'}[chatKind(message)], text:message.text})

export const chatMaxLength = 4000

// Everything the widget is configured with. Plain properties on the element: nothing is read from attributes,
// so the component never builds code from strings and the CSP needs no 'unsafe-eval'.
export function chatOptions() {
  const bubble = extra => ({bubble:{maxWidth:'92%', padding:'6px 10px', borderRadius:'12px', fontSize:'13px', lineHeight:'1.45', ...extra}})
  return {
    chatStyle: {width:'100%', height:'100%', border:'1px solid var(--fy-line, #ddd)', borderRadius:'12px', backgroundColor:'var(--fy-surface, #fff)', fontFamily:'inherit'},
    messageStyles: {default: {
      user: bubble({backgroundColor:'var(--fy-accent, #5b3df5)', color:'#fff'}),
      ai: bubble({backgroundColor:'var(--fy-accent-soft, #e0d0ff)', color:'inherit'}),
      note: bubble({backgroundColor:'transparent', color:'var(--fy-mute, #666)', fontStyle:'italic', border:'1px dashed var(--fy-line, #ddd)', fontSize:'12px'}),
    }},
    textInput: {characterLimit:chatMaxLength, placeholder:{text:'Mensaje para Crew…'},
      styles:{container:{borderRadius:'18px', border:'1px solid var(--fy-line, #ccc)', padding:'6px 12px', fontSize:'13px'}}},
    inputAreaStyle: {padding:'8px', borderTop:'1px solid var(--fy-line, #ddd)'},
    displayLoadingBubble: true,
    scrollButton: true,
    remarkable: {html:false, breaks:true, linkTarget:'_blank'},
    errorMessages: {displayServiceErrorMessages:true, overrides:{default:'No se pudo enviar el mensaje.'}},
  }
}
