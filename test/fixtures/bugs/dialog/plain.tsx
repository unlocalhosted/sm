// a dialog that only calls the handler (the shape of cal.com's ConfirmationDialogContent before 2a53614)
export function Confirm({ onConfirm, children }: any) {
  return <div>{children}<button onClick={(e) => onConfirm && onConfirm(e)}>OK</button></div>;
}
