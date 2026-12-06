import Header from "./components/Header";
import Data from "./pages/Data";
import Replay from "./pages/Replay";
import SideBar from "./components/SideBar";

import socket from "./utils/Socket";
import type { SocketData, TelemetryStatus } from "./utils/Socket";

import { useState, useEffect } from "react";

import { createTheme, ThemeProvider } from "@mui/material/styles";
import CssBaseline from "@mui/material/CssBaseline";

type AppPage = "live" | "replay";

const darkTheme = createTheme({
  palette: {
    mode: "dark",
    background: {
      default: "#242424",
    },
  },
  components: {
    MuiPaper: {
      styleOverrides: {
        root: {
          "&.MuiChartsTooltip-paper": {
            backgroundColor: "#1e1e1e",
            borderRadius: "8px",
            border: "1px solid #555",
            backgroundImage: "none",
          },
        },
      },
    },
  },
});

function App() {
  const [sideBar, setSideBar] = useState(false);
  const [activePage, setActivePage] = useState<AppPage>("live");
  const [data, setData] = useState<SocketData[]>(() => socket.getData());
  const [status, setStatus] = useState<TelemetryStatus>(() =>
    socket.getStatus(),
  );

  useEffect(() => {
    const unsubscribe = socket.subscribe(() => {
      setData([...socket.getData()]);
    });
    const unsubscribeStatus = socket.subscribeStatus(setStatus);
    socket.connect();

    return () => {
      unsubscribe();
      unsubscribeStatus();
      socket.disconnect();
    };
  }, []);

  return (
    <ThemeProvider theme={darkTheme}>
      <CssBaseline />
      <Header
        setSideBar={setSideBar}
        sideBar={sideBar}
        activePage={activePage}
        onNavigate={setActivePage}
      />
      <div className="w-screen min-h-16.75 h-[7.5vh] max-h-19 mx-auto px-4 sm:px-6 lg:px-8" />
      <SideBar open={sideBar} />
      <main
        className={`${sideBar ? "xl:w-[80%]" : "w-screen"} h-fit transition-all duration-300 ease-in-out m-0 p-0`}
      >
        {activePage === "live" ? (
          <Data data={data} status={status} />
        ) : (
          <Replay />
        )}
      </main>
    </ThemeProvider>
  );
}

export default App;
