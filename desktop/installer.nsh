!macro customInit
 ${IfNot} ${Silent}
  MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME} 설치를 계속하면 실행 중인 작업이 모두 멈춰요. 작업을 마친 뒤 계속해 주세요.$\r$\nRunning works will stop if you continue installing ${PRODUCT_NAME}." IDOK continueF23
  Quit
  continueF23:
 ${EndIf}
!macroend
