// Whether back and forward lead anywhere inside the app (the Navigation API counts only the app's own pages).
import {useEffect, useState} from 'react';

type Navigation = EventTarget & {canGoBack: boolean; canGoForward: boolean};
const navigation = () => (globalThis as {navigation?: Navigation}).navigation;
// A browser without the API cannot tell, so both stay usable.
const read = () => ({back: navigation()?.canGoBack ?? true, forward: navigation()?.canGoForward ?? true});

export function useHistoryEnds() {
  const [ends, setEnds] = useState(read);
  useEffect(() => {
    const target = navigation();
    if (!target) return;
    const update = () => setEnds(read());
    update();
    target.addEventListener('currententrychange', update);
    return () => target.removeEventListener('currententrychange', update);
  }, []);
  return ends;
}
