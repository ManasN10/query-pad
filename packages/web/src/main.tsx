import { createRoot } from 'react-dom/client';
import { Home } from './Home.tsx';
import { Notebook } from './Notebook.tsx';
import './styles.css';

const docId = /^\/d\/([\w-]+)$/.exec(location.pathname)?.[1];
createRoot(document.getElementById('root')!).render(docId ? <Notebook docId={docId} /> : <Home />);
