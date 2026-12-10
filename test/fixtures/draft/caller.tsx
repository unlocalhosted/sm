import { useState, useCallback } from 'react';
type Stage = 'predict' | 'animate' | 'show' | 'done';
export function Lesson({ after }: { after: (ms: number, f: () => void) => void }) {
  const [stage, setStage] = useState<Stage>('predict');
  const animate = useCallback(() => {
    setStage('animate');
    after(500, () => setStage('show'));
  }, [after]);
  const onCorrect = useCallback(() => {
    animate();
  }, [animate]);
  const finish = useCallback(() => setStage('done'), []);
  return (
    <div>
      {stage === 'predict' && <Gate onCorrect={onCorrect} />}
      {stage === 'show' && <button onClick={finish}>next</button>}
    </div>
  );
}
function Gate(p: { onCorrect: () => void }) { return <button onClick={p.onCorrect}>ok</button>; }
