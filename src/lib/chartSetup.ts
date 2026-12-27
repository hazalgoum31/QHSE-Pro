import {
  ArcElement,
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  Title,
  Tooltip,
} from 'chart.js';

ChartJS.register(
  CategoryScale,
  LinearScale,
  BarElement,
  LineElement,
  PointElement,
  ArcElement,
  Title,
  Tooltip,
  Legend
);

export function getChartColors(dark: boolean) {
  return {
    text: dark ? '#cbd5e1' : '#334155',
    muted: dark ? '#94a3b8' : '#64748b',
    grid: dark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.08)',
    teal: '#0f766e',
    tealSoft: dark ? '#14b8a6' : '#0d9488',
    amber: '#d97706',
    red: '#dc2626',
    emerald: '#16a34a',
    sky: '#0284c7',
    slate: dark ? '#64748b' : '#475569',
  };
}
