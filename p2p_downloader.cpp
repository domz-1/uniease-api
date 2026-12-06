#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>
#include <iomanip>
#include <unistd.h>
#include <sys/stat.h>

#include "NetDEVSDK.h"

static long long getFileSize(const std::string& path) {
    struct stat st;
    if (stat(path.c_str(), &st) == 0) {
        return st.st_size;
    }
    return -1;
}

static std::string urlEncode(const std::string& value) {
    std::ostringstream escaped;
    escaped.fill('0');
    escaped << std::hex;
    for (unsigned char c : value) {
        if (std::isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
            escaped << c;
        } else {
            escaped << std::uppercase << '%' << std::setw(2) << int(c) << std::nouppercase;
        }
    }
    return escaped.str();
}

int main(int argc, char* argv[]) {
    std::cout << std::unitbuf;
    std::cerr << std::unitbuf;

    if (argc < 7) {
        std::cerr << "Usage: " << argv[0]
                  << " <cloud_url> <email> <cloud_password> <device_name> <device_password> <ch:start:end:out.mp4> [...]\n";
        return 1;
    }

    std::string cloudUrl = argv[1];
    std::string email = argv[2];
    std::string cloudPassword = argv[3];
    std::string deviceName = argv[4];
    std::string devicePassword = argv[5];

    if (!NETDEV_Init()) {
        std::cerr << "NETDEV_Init failed, err=" << NETDEV_GetLastError() << "\n";
        return 2;
    }

    std::cout << "[P2P] Logging in to cloud: " << cloudUrl << "\n";
    LPVOID cloudHandle = NETDEV_LoginCloud(
        const_cast<char*>(cloudUrl.c_str()),
        const_cast<char*>(email.c_str()),
        const_cast<char*>(cloudPassword.c_str())
    );
    if (!cloudHandle) {
        std::cerr << "NETDEV_LoginCloud failed, err=" << NETDEV_GetLastError() << "\n";
        _exit(3);
    }

    NETDEV_CLOUD_DEV_LOGIN_INFO_S devInfo;
    std::memset(&devInfo, 0, sizeof(devInfo));
    std::strncpy(devInfo.szDeviceName, deviceName.c_str(), sizeof(devInfo.szDeviceName) - 1);
    if (!devicePassword.empty()) {
        std::strncpy(devInfo.szDevicePassword, devicePassword.c_str(), sizeof(devInfo.szDevicePassword) - 1);
    }
    devInfo.dwT2UTimeout = 25;
    devInfo.dwConnectMode = NETDEV_CLOUD_CONNECT_MODE_ALL;
    devInfo.dwLoginProto = NETDEV_LOGIN_PROTO_PRIVATE;

    NETDEV_LOGIN_INFO_S loginInfo;
    std::memset(&loginInfo, 0, sizeof(loginInfo));
    loginInfo.LoginType = NETDEV_LOGIN_TYPE_CLOUD_DEVICE;
    loginInfo.lpUserID = cloudHandle;
    loginInfo.pstCloudInfo = &devInfo;
    loginInfo.dwCloudFunVersion = 1;
    loginInfo.dwShareSrcType = 0;

    std::cout << "[P2P] Connecting to XVR over P2P...\n";
    LPVOID devHandle = NETDEV_LoginV2(&loginInfo);
    if (!devHandle) {
        std::cerr << "NETDEV_LoginV2 failed, err=" << NETDEV_GetLastError() << "\n";
        _exit(4);
    }
    std::cout << "[P2P] Connected to XVR!\n";

    std::string encodedPass = urlEncode(devicePassword);
    const char* streamEnv = std::getenv("UNIEASE_STREAM_INDEX");
    int preferredStream = streamEnv ? std::atoi(streamEnv) : 1; // 1 = Sub-stream (bandwidth saver), 0 = Main-stream
    int successCount = 0;
    int totalClips = argc - 6;

    for (int i = 6; i < argc; i++) {
        int currentIndex = i - 5;
        std::string spec = argv[i];
        auto p1 = spec.find(':');
        auto p2 = (p1 == std::string::npos) ? std::string::npos : spec.find(':', p1 + 1);
        auto p3 = (p2 == std::string::npos) ? std::string::npos : spec.find(':', p2 + 1);
        if (p1 == std::string::npos || p2 == std::string::npos || p3 == std::string::npos) {
            std::cerr << "[P2P] Invalid segment spec: " << spec << "\n";
            std::cout << "PROGRESS:" << currentIndex << ":" << totalClips << ":0:fail\n";
            continue;
        }

        int channel = std::atoi(spec.substr(0, p1).c_str());
        long long startTs = std::atoll(spec.substr(p1 + 1, p2 - p1 - 1).c_str());
        long long endTs = std::atoll(spec.substr(p2 + 1, p3 - p2 - 1).c_str());
        std::string outPath = spec.substr(p3 + 1);
        long long duration = std::max(5LL, endTs - startTs);

        NETDEV_PLAYBACKCOND_S cond;
        std::memset(&cond, 0, sizeof(cond));
        cond.dwChannelID = channel;
        cond.tBeginTime = startTs;
        cond.tEndTime = endTs;
        cond.dwLinkMode = NETDEV_TRANS_PROTOCOL_TCP;
        cond.dwFileType = NETDEV_TYPE_STORE_TYPE_ALL;
        cond.dwDownloadSpeed = NETDEV_DOWNLOAD_SPEED_FOUR;
        cond.dwStreamMode = 0;
        cond.dwStreamIndex = preferredStream;
        cond.dwRecordLocation = 0;

        char replayUrl[1024] = {0};
        if (!NETDEV_GetReplayUrl_V30(devHandle, &cond, replayUrl) || replayUrl[0] == '\0') {
            if (preferredStream != 0) {
                cond.dwStreamIndex = 0;
                NETDEV_GetReplayUrl_V30(devHandle, &cond, replayUrl);
            }
        }
        if (replayUrl[0] == '\0') {
            std::cerr << "[P2P] NETDEV_GetReplayUrl_V30 failed for ch" << channel << " [" << startTs << "-" << endTs
                      << "], err=" << NETDEV_GetLastError() << "\n";
            std::cout << "PROGRESS:" << currentIndex << ":" << totalClips << ":" << channel << ":fail\n";
            continue;
        }

        std::string fullUrl(replayUrl);
        if (fullUrl.rfind("rtsp://", 0) == 0 && fullUrl.find('@') == std::string::npos && !devicePassword.empty()) {
            fullUrl = "rtsp://admin:" + encodedPass + "@" + fullUrl.substr(7);
        }

        std::cout << "[P2P] (" << currentIndex << "/" << totalClips << ") Downloading ch" << channel
                  << " [" << startTs << " -> " << endTs << "] (" << duration << "s)\n";
        long long timeoutSec = std::max(45LL, duration * 3 + 30);
        std::string cmd = "timeout " + std::to_string(timeoutSec) +
                          " ffmpeg -hide_banner -loglevel error -y -fflags +genpts -rtsp_transport tcp -i \"" + fullUrl +
                          "\" -c:v copy -c:a aac -b:a 64k -movflags +faststart -t " + std::to_string(duration + 1) +
                          " \"" + outPath + "\"";
        int rc = std::system(cmd.c_str());
        long long sz = getFileSize(outPath);
        if (rc == 0 && sz > 1024) {
            std::cout << "[P2P] Saved " << outPath << " (" << sz << " bytes)\n";
            successCount++;
            std::cout << "PROGRESS:" << currentIndex << ":" << totalClips << ":" << channel << ":ok\n";
        } else {
            std::cerr << "[P2P] Failed segment " << outPath << " (rc=" << rc << ", size=" << sz << ")\n";
            std::cout << "PROGRESS:" << currentIndex << ":" << totalClips << ":" << channel << ":fail\n";
        }
    }

    NETDEV_Logout(devHandle);
    std::cout << "[P2P] Done! Downloaded " << successCount << " clip(s).\n";
    _exit(successCount > 0 ? 0 : 5);
}
